// lib/ai/jobs.ts
//
// Creating and dispatching AI jobs. A job and its credit hold are written in one transaction, so a
// job never exists without its credits reserved and credits are never held without a job.

import mongoose, { type Types } from "mongoose";
import { z } from "zod";

import { type AiJobKind, FundedBy } from "../../contract/ai.ts";
import AiJob, { type AiJobDocument } from "../../models/aiJob.model.ts";
import { ensureMonthlyGrant, reserveCredits } from "../credits.ts";
import { HttpError } from "../http.ts";
import { AI_JOB_EVENT, inngest, jobRunnerMode } from "../inngest.ts";
import { JOB_STEPS } from "./config.ts";
import { JobFailure } from "./errors.ts";
import { failJob, inlineStep, runJob } from "./runner.ts";

type ObjectIdLike = Types.ObjectId | string;

export async function dispatchJob(jobId: ObjectIdLike): Promise<void> {
  if (jobRunnerMode() === "inngest") {
    await inngest.send({ name: AI_JOB_EVENT, data: { jobId: String(jobId) } });
    return;
  }
  setImmediate(() => {
    runJob(String(jobId), inlineStep()).catch((error: unknown) => {
      console.error(`[ai] in-process job ${String(jobId)} crashed:`, error);
    });
  });
}

/** What reserveCredits (lib/credits.ts) reports about who paid. */
const Reservation = z.object({ fundedBy: FundedBy });

/**
 * Creates a job, reserves its credits, runs `beforeDispatch(job)` (e.g. storing a receipt image the
 * job will read), then dispatches it. Throws InsufficientCreditsError (402) from lib/credits.ts, or
 * an HttpError 503 (code AI_UNAVAILABLE) if dispatch fails.
 *
 * `poolTripId`: the trip whose shared credit pool may pay (ai-plan §8.3) — only passed when the
 * requester is an owner or editor of it. The pool pays when it covers the whole cost.
 */
export async function createJob({
  userId,
  kind,
  input = {},
  trip = null,
  thread = null,
  cost,
  poolTripId = null,
  beforeDispatch,
}: {
  userId: Types.ObjectId;
  kind: AiJobKind;
  input?: Record<string, unknown>;
  trip?: ObjectIdLike | null;
  thread?: ObjectIdLike | null;
  cost: number;
  poolTripId?: ObjectIdLike | null;
  beforeDispatch?: (job: AiJobDocument) => Promise<unknown>;
}): Promise<AiJobDocument> {
  await ensureMonthlyGrant(userId);

  const session = await mongoose.startSession();
  let created: AiJobDocument | undefined;
  try {
    await session.withTransaction(async () => {
      const [job] = await AiJob.create(
        [
          {
            user: userId,
            kind,
            input,
            trip,
            thread,
            cost,
            steps: JOB_STEPS[kind].map((step) => ({ ...step, status: "pending" })),
          },
        ],
        { session },
      );
      if (!job) throw new Error("AiJob.create returned no document");
      const { fundedBy } = Reservation.parse(
        await reserveCredits({ userId, jobId: job._id, amount: cost, session, poolTripId }),
      );
      if (fundedBy !== "user") {
        job.fundedBy = fundedBy;
        await AiJob.updateOne({ _id: job._id }, { $set: { fundedBy } }, { session });
      }
      created = job;
    });
  } finally {
    await session.endSession();
  }
  // withTransaction resolves only after its callback has completed, which sets `created`.
  const job = created;
  if (!job) throw new Error("The job transaction finished without creating a job");

  try {
    if (beforeDispatch) await beforeDispatch(job);
    await dispatchJob(job._id);
  } catch (error) {
    console.error(`[ai] couldn't start job ${String(job._id)}:`, error);
    await failJob(job._id, new JobFailure("DISPATCH_FAILED", "Couldn't start this. Your credits were refunded."));
    throw new HttpError(503, "The AI service is unavailable right now. Try again shortly.", { code: "AI_UNAVAILABLE" });
  }

  return job;
}

/**
 * In-process jobs don't survive a restart. On boot, fail and refund any that were left mid-run.
 * (Inngest-run jobs resume on their own, so this only applies in inline mode.)
 */
export async function recoverStaleJobs(): Promise<void> {
  if (jobRunnerMode() !== "inline") return;
  const stale = await AiJob.find({ status: { $in: ["queued", "running"] } }).select("_id").lean();
  for (const { _id } of stale) {
    await failJob(
      _id,
      new JobFailure("INTERRUPTED", "This was interrupted by a server restart. Your credits were refunded."),
    );
  }
  if (stale.length) console.log(`[ai] refunded ${stale.length} job(s) interrupted by a restart`);
}
