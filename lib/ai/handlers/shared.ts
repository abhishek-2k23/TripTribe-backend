// lib/ai/handlers/shared.ts

import { z } from "zod";

import { AiJobKind, type AiJobResult } from "../../../contract/ai.ts";
import { Id } from "../../../contract/http.ts";
import { wire } from "../../http.ts";
import AiJob from "../../../models/aiJob.model.ts";
import { JobFailure } from "../errors.ts";
import { memo, type StepRunner, type StepTools } from "../runner.ts";

/** What every job handler is given. */
export interface JobContext {
  jobId: string;
  step: StepTools;
  runStep: StepRunner;
}

/** A job handler resolves to the job's result, stored on the job and served by `GET /ai/jobs/:jobId`. */
export type JobHandler<R extends AiJobResult> = (context: JobContext) => Promise<R>;

/** The job's inputs, as JSON. `input` is per kind; each handler parses what it reads. */
export const LoadedJob = z.object({
  _id: Id,
  user: Id,
  kind: AiJobKind,
  trip: Id.nullish(),
  thread: Id.nullish(),
  // Absent when it was empty: Mongoose doesn't store empty objects.
  input: z.unknown().optional(),
  cost: z.number(),
});
export type LoadedJob = z.infer<typeof LoadedJob>;

/** The job's inputs as a memoized, JSON-safe step. */
export const loadJob = (step: StepTools, jobId: string): Promise<LoadedJob> =>
  memo(step, "load", LoadedJob, async () => {
    const job = await AiJob.findById(jobId).select("user trip thread input cost kind").lean();
    if (!job) throw new JobFailure("JOB_NOT_FOUND", "This job no longer exists.");
    return wire(job);
  });
