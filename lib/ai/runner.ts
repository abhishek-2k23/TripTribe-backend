// lib/ai/runner.ts
//
// Runs one AI job, step by step. The same code path serves Inngest (durable, retried steps) and the
// in-process fallback used when Inngest isn't configured (lib/inngest.ts).
//
// Inngest memoizes each completed step and replays the function to continue, so everything with a
// side effect happens inside a step, and step results are plain JSON. A replayed result comes back
// from outside the process, so every step's result is parsed with a Zod schema (`memo`, `runStep`).
//
// Failure handling: user-facing failures (JobFailure), refusals, rejected requests and malformed
// output are recorded on the job and never retried. Transient failures (rate limits, overload,
// network, database hiccups) are retried by the runner. When a job ends failed or cancelled, its
// credits are refunded.

import Anthropic from "@anthropic-ai/sdk";
import { NonRetriableError } from "inngest";
import type { Types, UpdateQuery } from "mongoose";
import type { z } from "zod";

import { type AiJobKind, AiJobKind as AiJobKindSchema } from "../../contract/ai.ts";
import AiJob, { type AiJobFields } from "../../models/aiJob.model.ts";
import { refundJob } from "../credits.ts";
import { notifyJobDone } from "../push.ts";
import type { AiUsage } from "./client.ts";
import { AiOutputError, AiRefusalError, JobFailure } from "./errors.ts";
import { handlers } from "./handlers/index.ts";

const GENERIC_FAILURE = "Something went wrong while working on this. Your credits were refunded.";

type JobId = string | Types.ObjectId;

/**
 * Runs `fn` once as a named, memoized step and resolves to its JSON result. Inngest's `step` and
 * `inlineStep()` both fit.
 */
export interface StepTools {
  run(id: string, fn: () => Promise<unknown>): Promise<unknown>;
}

/** External API calls a step made, added to the job's `apiCalls` counters. */
export type ApiCalls = Partial<Record<"places" | "routes" | "weather", number>>;

/** What a tracked step's body returns: its value, plus the cost record. */
export interface StepOutcome<T> {
  value: T;
  usage?: AiUsage[];
  apiCalls?: ApiCalls;
}

/** A tracked step (see `createStepRunner`). */
export type StepRunner = <S extends z.ZodType>(
  key: string,
  schema: S,
  fn: () => Promise<StepOutcome<z.input<S>>>,
) => Promise<z.output<S>>;

/** A memoized step whose result is parsed with `schema`. */
export async function memo<S extends z.ZodType>(
  step: StepTools,
  id: string,
  schema: S,
  fn: () => Promise<z.input<S>>,
): Promise<z.output<S>> {
  return schema.parse(await step.run(id, fn));
}

interface Outcome {
  retryable: boolean;
  code: string;
  message: string;
}

/** A field an arbitrary error may carry (lib/places.ts errors set `retryable` and `code`). */
function errorField(error: unknown, key: string): unknown {
  return typeof error === "object" && error !== null && key in error
    ? (error as Record<string, unknown>)[key] // `key in error` was just checked
    : undefined;
}

function classify(error: unknown): Outcome {
  if (error instanceof JobFailure) return { retryable: false, code: error.code, message: error.message };
  if (error instanceof AiRefusalError) {
    return { retryable: false, code: "REFUSED", message: "This request couldn't be completed. Try rephrasing it." };
  }
  if (error instanceof AiOutputError) {
    return { retryable: false, code: "AI_OUTPUT_INVALID", message: GENERIC_FAILURE };
  }
  if (error instanceof Anthropic.APIConnectionError || error instanceof Anthropic.RateLimitError) {
    return { retryable: true, code: "AI_UNAVAILABLE", message: GENERIC_FAILURE };
  }
  if (error instanceof Anthropic.APIError) {
    const status = error.status ?? 0;
    if (status >= 500) return { retryable: true, code: "AI_UNAVAILABLE", message: GENERIC_FAILURE };
    return { retryable: false, code: "AI_REQUEST_REJECTED", message: GENERIC_FAILURE };
  }
  if (error instanceof NonRetriableError || errorField(error, "retryable") === false) {
    const code = errorField(error, "code");
    return { retryable: false, code: typeof code === "string" ? code : "FAILED", message: GENERIC_FAILURE };
  }
  return { retryable: true, code: "FAILED", message: GENERIC_FAILURE };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function recordError(jobId: JobId, code: string, message: string): Promise<void> {
  await AiJob.updateOne({ _id: jobId, "error.code": { $exists: false } }, { $set: { error: { code, message } } });
}

/**
 * A tracked step: marks it running/done in `job.steps`, records usage and API call counts, and turns
 * non-retryable errors into NonRetriableError so they aren't retried. `fn` returns
 * `{ value, usage?, apiCalls? }`; the step resolves to `value`, parsed with `schema`.
 */
export function createStepRunner(jobId: JobId, step: StepTools): StepRunner {
  return async (key, schema, fn) =>
    schema.parse(
      await step.run(key, async () => {
        const job = await AiJob.findById(jobId).select("cancelRequested").lean();
        if (!job) throw new NonRetriableError("AI job not found");
        if (job.cancelRequested) {
          await recordError(jobId, "CANCELLED", "Cancelled. Your credits were refunded.");
          throw new NonRetriableError("Job cancelled");
        }

        await AiJob.updateOne(
          { _id: jobId, "steps.key": key },
          { $set: { "steps.$.status": "running", "steps.$.startedAt": new Date() } },
        );

        try {
          const out = await fn();
          const update: UpdateQuery<AiJobFields> = {
            $set: { "steps.$.status": "done", "steps.$.finishedAt": new Date() },
          };
          if (out.usage?.length) update.$push = { usage: { $each: out.usage } };
          if (out.apiCalls) {
            update.$inc = Object.fromEntries(
              Object.entries(out.apiCalls).map(([name, count]) => [`apiCalls.${name}`, count]),
            );
          }
          await AiJob.updateOne({ _id: jobId, "steps.key": key }, update);
          return out.value ?? null;
        } catch (error) {
          const usage = errorField(error, "usage");
          if (Array.isArray(usage) && usage.length) {
            await AiJob.updateOne({ _id: jobId }, { $push: { usage: { $each: usage } } });
          }
          const outcome = classify(error);
          if (!outcome.retryable) {
            console.warn(`[ai] job ${String(jobId)} step ${key} failed (${outcome.code}):`, messageOf(error));
            await recordError(jobId, outcome.code, outcome.message);
            throw new NonRetriableError(outcome.message);
          }
          throw error;
        }
      }),
    );
}

export async function failJob(jobId: JobId, error?: unknown): Promise<boolean> {
  const job = await AiJob.findById(jobId);
  if (!job || ["succeeded", "failed", "cancelled"].includes(job.status)) return false;

  const outcome = error ? classify(error) : null;
  const code = job.error?.code || (outcome?.code ?? "FAILED");
  if (!job.error?.code) job.error = { code, message: outcome?.message ?? GENERIC_FAILURE };

  job.status = job.cancelRequested || code === "CANCELLED" ? "cancelled" : "failed";
  for (const step of job.steps) {
    if (step.status === "running") step.status = "failed";
    else if (step.status === "pending") step.status = "skipped";
  }
  job.finishedAt = new Date();
  await job.save();
  await refundJob(job._id);
  await notifyJobDone(job._id);
  return true;
}

export async function runJob(jobId: string, step: StepTools): Promise<{ skipped: true } | { status: "succeeded" | "failed" }> {
  const kind: AiJobKind | null = await memo(step, "start", AiJobKindSchema.nullable(), async () => {
    const job = await AiJob.findOneAndUpdate(
      { _id: jobId, status: { $in: ["queued", "running"] } },
      { $set: { status: "running" }, $min: { startedAt: new Date() } },
      { new: true },
    )
      .select("kind")
      .lean();
    return job?.kind ?? null;
  });

  if (!kind) return { skipped: true };

  try {
    const result = await handlers[kind]({ jobId, step, runStep: createStepRunner(jobId, step) });
    await step.run("finish", async () => {
      const finished = await AiJob.updateOne(
        { _id: jobId, status: "running" },
        { $set: { status: "succeeded", result, finishedAt: new Date() } },
      );
      // Inside the step, so a replayed Inngest function doesn't notify twice.
      if (finished.modifiedCount) await notifyJobDone(jobId);
      return true;
    });
    return { status: "succeeded" };
  } catch (error) {
    await step.run("fail", () => failJob(jobId, error));
    return { status: "failed" };
  }
}

/** Step tools for running a job in-process: light retries, JSON round-trip like Inngest's memoization. */
export function inlineStep(): StepTools {
  return {
    run: async (_id, fn) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const result = await fn();
          return result === undefined ? null : JSON.parse(JSON.stringify(result));
        } catch (error) {
          if (error instanceof NonRetriableError || attempt >= 3) throw error;
          await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
        }
      }
    },
  };
}
