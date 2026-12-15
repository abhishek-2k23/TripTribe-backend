// controllers/ai.controller.ts
//
// AI routes. Every action that calls Claude is a background job: the route validates, reserves
// credits and returns 202 with a job id; the client polls GET /ai/jobs/:jobId for progress and the
// result (ai-plan §7, design.md D-038).

import type { RequestHandler } from "express";
import type { Types } from "mongoose";
import type { z } from "zod";

import type {
  AiJob as AiJobSchema} from "../contract/ai.ts";
import {
  aiRoutes,
  BudgetEstimate,
  ChatResult,
  PackingResult,
  PlanResult,
  ReceiptResult,
  ReceiptScanFields,
  AiWeatherDay,
} from "../contract/ai.ts";
import { aiConfigured, CREDIT_COST, PLAN, planCredits, plannerConfigured } from "../lib/ai/config.ts";
import { createJob } from "../lib/ai/jobs.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { jobRunnerMode } from "../lib/inngest.ts";
import { addActivityToDay, tripDayIds } from "../lib/itinerary.ts";
import { bumpRevisionFor, socketServer } from "../lib/revisions.ts";
import { currentUser } from "../middleware/auth.ts";
import { findMember } from "../middleware/membership.ts";
import AiJob, { type AiJobFields } from "../models/aiJob.model.ts";
import AiMessage from "../models/aiMessage.model.ts";
import AiThread from "../models/aiThread.model.ts";
import AiUpload from "../models/aiUpload.model.ts";
import ItineraryProposal, { type ItineraryProposalDocument } from "../models/itineraryProposal.model.ts";
import Trip, { type TripDocument, type TripRole } from "../models/trip.model.ts";

const EDIT_ROLES: readonly TripRole[] = ["owner", "editor"];
/** Viewers use their own credits; owners and editors may spend the trip's pool (ai-plan §8.3). */
const poolFor = (trip: TripDocument, role: TripRole): Types.ObjectId | null =>
  EDIT_ROLES.includes(role) ? trip._id : null;

const ACTIVE = { $in: ["queued", "running"] };

/** The trip, if the user is a member (with one of `roles`); otherwise the error the old routes gave. */
async function loadMemberTrip(
  tripId: string | Types.ObjectId,
  userId: Types.ObjectId,
  roles?: readonly TripRole[],
): Promise<{ trip: TripDocument; role: TripRole }> {
  const trip = await Trip.findById(tripId);
  if (!trip) throw new HttpError(404, "Trip not found");
  const member = findMember(trip, userId);
  if (!member) throw new HttpError(403, "You are not part of this trip");
  if (roles && !roles.includes(member.role)) {
    throw new HttpError(403, "Only the trip owner or an editor can do this");
  }
  return { trip, role: member.role };
}

/* ------------------------------------------------------------------ *
 * Jobs as clients see them
 * ------------------------------------------------------------------ */

type PublicJob = z.input<typeof AiJobSchema>;

/**
 * A stored result, parsed with its kind's schema. `result` is Mixed in the model; the handlers
 * write it in these shapes, so a mismatch is logged and served as no result rather than failing
 * the poll.
 */
function readResult<T>(schema: z.ZodType<T>, job: { _id: unknown; result: unknown }): T | null {
  if (job.result === null || job.result === undefined) return null;
  const parsed = schema.safeParse(job.result);
  if (parsed.success) return parsed.data;
  console.error(`[ai] job ${String(job._id)} has a malformed result:`, parsed.error.message);
  return null;
}

/** A job as stored (a lean result or a document). */
type StoredJob = Pick<
  AiJobFields,
  | "kind"
  | "status"
  | "cost"
  | "trip"
  | "thread"
  | "proposal"
  | "steps"
  | "result"
  | "error"
  | "cancelRequested"
  | "createdAt"
  | "startedAt"
  | "finishedAt"
> & { _id: Types.ObjectId };

function publicJob(job: StoredJob): PublicJob {
  const fields = wire({
    _id: job._id,
    status: job.status,
    cost: job.cost,
    trip: job.trip ?? null,
    thread: job.thread ?? null,
    proposal: job.proposal ?? null,
    steps: job.steps,
    error: job.error?.code ? { code: job.error.code, message: job.error.message ?? "" } : null,
    cancelRequested: job.cancelRequested ?? false,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
  });
  switch (job.kind) {
    case "chat":
      return { ...fields, kind: "chat", result: readResult(ChatResult, job) };
    case "packing":
      return { ...fields, kind: "packing", result: readResult(PackingResult, job) };
    case "receipt":
      return { ...fields, kind: "receipt", result: readResult(ReceiptResult, job) };
    case "plan":
      return { ...fields, kind: "plan", result: readResult(PlanResult, job) };
  }
}

/** Gate for routes that call Claude. */
export const requireAi: RequestHandler = (req, res, next) => {
  if (aiConfigured()) {
    next();
    return;
  }
  next(new HttpError(503, "AI features aren't set up on this server yet.", { code: "AI_NOT_CONFIGURED" }));
};

/** Gate for trip planning, which also needs Google Maps. Checked before the request is read. */
export const requirePlanner: RequestHandler = (req, res, next) => {
  if (plannerConfigured()) {
    next();
    return;
  }
  next(
    new HttpError(503, "Trip planning needs Google Maps, which isn't set up on this server yet.", {
      code: "PLANNER_NOT_CONFIGURED",
    }),
  );
};

/* ------------------------------------------------------------------ *
 * Status and threads
 * ------------------------------------------------------------------ */

// GET /api/ai/status
export const getAiStatus = handle(aiRoutes.status, async () =>
  success({
    ai: aiConfigured(),
    planner: {
      available: aiConfigured() && plannerConfigured(),
      reason: plannerConfigured() ? null : "Trip planning needs Google Maps, which isn't set up yet.",
    },
    jobRunner: jobRunnerMode(),
    costs: { ...CREDIT_COST, plan: PLAN },
  }),
);

// POST /api/ai/threads
export const createThread = handle(aiRoutes.createThread, async ({ body }, req, res) => {
  const user = currentUser(req);
  const trip = body.tripId ? (await loadMemberTrip(body.tripId, user._id)).trip : null;
  const thread = await AiThread.create({
    user: user._id,
    trip: trip?._id ?? null,
    title: body.title?.trim().slice(0, 80) || (trip ? `Planning ${trip.name}` : "New conversation"),
  });
  res.status(201);
  return success(wire(thread));
});

// GET /api/ai/threads
export const listThreads = handle(aiRoutes.listThreads, async ({ query }, req) => {
  const user = currentUser(req);
  const threads = await AiThread.find(query.tripId ? { user: user._id, trip: query.tripId } : { user: user._id })
    .sort({ lastMessageAt: -1 })
    .limit(50)
    .lean();
  return { success: true as const, count: threads.length, data: wire(threads) };
});

// DELETE /api/ai/threads/:threadId
export const deleteThread = handle(aiRoutes.deleteThread, async ({ params }, req) => {
  const { threadId } = params;
  const thread = await AiThread.findOne({ _id: threadId, user: currentUser(req)._id }).select("_id").lean();
  if (!thread) throw new HttpError(404, "Conversation not found");
  // The job would finish by writing its reply into a conversation that no longer exists.
  if (await AiJob.exists({ thread: threadId, status: ACTIVE })) {
    throw new HttpError(409, "A reply is still being written. Delete the conversation once it's done.");
  }

  await AiMessage.deleteMany({ thread: threadId });
  // Jobs stay as the record behind the credit ledger and cost tracking, minus what was said in
  // them. A plan job's request also lives on its proposal, which belongs to the trip.
  await AiJob.updateMany({ thread: threadId, kind: "chat" }, { $set: { input: {}, result: null }, $unset: { thread: 1 } });
  await AiJob.updateMany({ thread: threadId }, { $unset: { thread: 1 } });
  await AiThread.deleteOne({ _id: threadId });
  return { success: true as const, message: "Conversation deleted" };
});

// GET /api/ai/threads/:threadId/messages
export const getThreadMessages = handle(aiRoutes.threadMessages, async ({ params }, req) => {
  const { threadId } = params;
  const thread = await AiThread.findOne({ _id: threadId, user: currentUser(req)._id }).lean();
  if (!thread) throw new HttpError(404, "Conversation not found");
  const [messages, activeJob] = await Promise.all([
    AiMessage.find({ thread: threadId }).sort({ createdAt: 1 }).limit(200).lean(),
    // Lets a client that left mid-reply pick the progress back up.
    AiJob.findOne({ thread: threadId, status: ACTIVE }).sort({ createdAt: -1 }).lean(),
  ]);
  return success({
    thread: wire(thread),
    messages: wire(messages),
    activeJob: activeJob ? publicJob(activeJob) : null,
  });
});

/* ------------------------------------------------------------------ *
 * Job-starting routes
 * ------------------------------------------------------------------ */

// POST /api/ai/chat
export const sendChatMessage = handle(aiRoutes.chat, async ({ body }, req, res) => {
  const user = currentUser(req);
  const text = body.message;

  let thread;
  if (body.threadId) {
    thread = await AiThread.findOne({ _id: body.threadId, user: user._id });
    if (!thread) throw new HttpError(404, "Conversation not found");
  } else {
    const tripRef = body.tripId ? (await loadMemberTrip(body.tripId, user._id)).trip._id : null;
    thread = await AiThread.create({ user: user._id, trip: tripRef, title: text.slice(0, 60) });
  }

  // Someone removed from a trip loses access to its context, even in an existing conversation.
  let poolTripId: Types.ObjectId | null = null;
  if (thread.trip) {
    const { trip, role } = await loadMemberTrip(thread.trip, user._id);
    poolTripId = poolFor(trip, role);
  }

  if (await AiJob.exists({ thread: thread._id, status: ACTIVE })) {
    throw new HttpError(409, "Wait for the current reply before sending another message", {
      code: "REPLY_IN_PROGRESS",
    });
  }

  const userMessage = await AiMessage.create({ thread: thread._id, user: user._id, role: "user", content: text });
  await AiThread.updateOne({ _id: thread._id }, { $set: { lastMessageAt: userMessage.createdAt } });

  let job;
  try {
    job = await createJob({
      userId: user._id,
      kind: "chat",
      input: { messageId: userMessage._id },
      trip: thread.trip,
      thread: thread._id,
      cost: CREDIT_COST.chat,
      poolTripId,
    });
  } catch (error) {
    // Without a job, the question would sit unanswered in the thread. createJob throws HttpErrors:
    // 402 InsufficientCreditsError (lib/credits.ts) or 503 AI_UNAVAILABLE (lib/ai/jobs.ts).
    if (error instanceof HttpError && (error.status === 402 || error.status === 503)) {
      await AiMessage.deleteOne({ _id: userMessage._id }).catch(() => {});
    }
    throw error;
  }

  res.status(202);
  return success(
    wire({
      jobId: job._id,
      threadId: thread._id,
      messageId: userMessage._id,
      cost: job.cost,
      fundedBy: job.fundedBy,
    }),
  );
});

/** The 202 body of the routes that only start a job. */
const started = (job: { _id: Types.ObjectId; cost: number; fundedBy: "user" | "pool" }) =>
  success(wire({ jobId: job._id, cost: job.cost, fundedBy: job.fundedBy }));

// POST /api/ai/packing-list
export const requestPackingList = handle(aiRoutes.packingList, async ({ body }, req, res) => {
  const user = currentUser(req);
  const { trip, role } = await loadMemberTrip(body.tripId, user._id);

  const job = await createJob({
    userId: user._id,
    kind: "packing",
    trip: trip._id,
    cost: CREDIT_COST.packing,
    poolTripId: poolFor(trip, role),
  });
  res.status(202);
  return started(job);
});

// POST /api/ai/receipt (multipart, field `image`; see routes/ai.routes.ts for the upload limits)
export const requestReceiptScan = handle(aiRoutes.receipt, async (input, req, res) => {
  const user = currentUser(req);
  const file = req.file;
  if (!file) {
    throw new HttpError(400, "Attach a receipt photo as `image` — JPEG, PNG, WebP or GIF, up to 5 MB");
  }

  const fields = ReceiptScanFields.safeParse(req.body ?? {});
  if (!fields.success) throw new HttpError(400, fields.error.issues[0]?.message ?? "Invalid request");

  let tripRef: Types.ObjectId | null = null;
  let poolTripId: Types.ObjectId | null = null;
  if (fields.data.tripId) {
    const { trip, role } = await loadMemberTrip(fields.data.tripId, user._id);
    tripRef = trip._id;
    poolTripId = poolFor(trip, role);
  }

  const job = await createJob({
    poolTripId,
    userId: user._id,
    kind: "receipt",
    input: { fileName: file.originalname?.slice(0, 120) ?? null },
    trip: tripRef,
    cost: CREDIT_COST.receipt,
    beforeDispatch: (created) =>
      AiUpload.create({
        user: user._id,
        job: created._id,
        mimeType: file.mimetype,
        data: file.buffer,
      }),
  });
  res.status(202);
  return started(job);
});

// POST /api/ai/plan (behind requirePlanner)
export const requestPlan = handle(aiRoutes.plan, async ({ body }, req, res) => {
  const user = currentUser(req);
  const request = body.request ?? "";

  const { trip, role } = await loadMemberTrip(body.tripId, user._id, EDIT_ROLES);

  const days = tripDayIds(trip.startDate, trip.endDate).length;
  if (days > PLAN.maxDays) throw new HttpError(400, `AI plans cover trips of up to ${PLAN.maxDays} days`);

  if (await AiJob.exists({ trip: trip._id, kind: "plan", status: ACTIVE })) {
    throw new HttpError(409, "A plan for this trip is already being built", { code: "PLAN_IN_PROGRESS" });
  }

  const job = await createJob({
    userId: user._id,
    kind: "plan",
    input: { request, days },
    trip: trip._id,
    cost: planCredits(days),
    poolTripId: poolFor(trip, role),
  });
  res.status(202);
  return started(job);
});

/* ------------------------------------------------------------------ *
 * Plans, jobs, proposals
 * ------------------------------------------------------------------ */

// GET /api/ai/plans?tripId=
// A trip's recent proposals and the plan being built right now, if any — any member.
export const listTripPlans = handle(aiRoutes.plans, async ({ query }, req) => {
  const user = currentUser(req);
  const { trip } = await loadMemberTrip(query.tripId, user._id);
  const tripId = trip._id;

  const [proposals, activeJob] = await Promise.all([
    ItineraryProposal.find({ trip: tripId })
      .sort({ createdAt: -1 })
      .limit(10)
      .select("status summary request days.activities._id acceptedActivityIds createdBy createdAt")
      .lean(),
    AiJob.findOne({ trip: tripId, kind: "plan", status: ACTIVE }).sort({ createdAt: -1 }).lean(),
  ]);

  return success({
    // Only the requester can poll a job, so others see that a plan is on the way but not its steps.
    activeJob: activeJob
      ? String(activeJob.user) === String(user._id)
        ? publicJob(activeJob)
        : { _id: String(activeJob._id), kind: "plan" as const, status: activeJob.status, mine: false as const }
      : null,
    proposals: proposals.map((proposal) => ({
      _id: String(proposal._id),
      status: proposal.status,
      summary: proposal.summary,
      request: proposal.request,
      createdBy: String(proposal.createdBy),
      createdAt: proposal.createdAt.toISOString(),
      activityCount: proposal.days.reduce((count, day) => count + day.activities.length, 0),
      acceptedCount: proposal.acceptedActivityIds.length,
    })),
  });
});

// GET /api/ai/jobs/:jobId
export const getJob = handle(aiRoutes.job, async ({ params }, req) => {
  const job = await AiJob.findOne({ _id: params.jobId, user: currentUser(req)._id }).lean();
  if (!job) throw new HttpError(404, "Job not found");
  return success(publicJob(job));
});

// POST /api/ai/jobs/:jobId/cancel
export const cancelJob = handle(aiRoutes.cancelJob, async ({ params }, req, res) => {
  const { jobId } = params;
  const userId = currentUser(req)._id;
  const job = await AiJob.findOneAndUpdate(
    { _id: jobId, user: userId, status: ACTIVE },
    { $set: { cancelRequested: true } },
    { new: true },
  ).lean();
  if (!job) {
    const exists = await AiJob.exists({ _id: jobId, user: userId });
    throw exists ? new HttpError(409, "This has already finished") : new HttpError(404, "Job not found");
  }
  // The runner stops at the next step and refunds the credits.
  res.status(202);
  return success(publicJob(job));
});

/**
 * A proposal as clients see it. `weather` and `budgetEstimate` are Mixed in the model; the plan
 * job writes them in the contract's shapes, so they're parsed rather than passed through untyped.
 */
function publicProposal(proposal: ItineraryProposalDocument) {
  const weather = AiWeatherDay.array().safeParse(proposal.weather);
  const budget = BudgetEstimate.nullable().safeParse(proposal.budgetEstimate ?? null);
  if (!weather.success || !budget.success) {
    console.error(`[ai] proposal ${String(proposal._id)} has a malformed weather or budget estimate`);
  }
  // A plain object, not the document: spreading a document copies Mongoose internals, not fields.
  const json = wire(proposal.toObject());
  return {
    ...json,
    weather: weather.success ? weather.data : [],
    budgetEstimate: budget.success ? budget.data : null,
  };
}

async function loadProposal(proposalId: string, userId: Types.ObjectId, roles?: readonly TripRole[]) {
  const proposal = await ItineraryProposal.findById(proposalId);
  if (!proposal) throw new HttpError(404, "Plan not found");
  await loadMemberTrip(proposal.trip, userId, roles);
  return proposal;
}

// GET /api/ai/proposals/:proposalId
export const getProposal = handle(aiRoutes.proposal, async ({ params }, req) => {
  const proposal = await loadProposal(params.proposalId, currentUser(req)._id);
  return success(publicProposal(proposal));
});

// POST /api/ai/proposals/:proposalId/accept
export const acceptProposal = handle(aiRoutes.acceptProposal, async ({ params, body }, req) => {
  const user = currentUser(req);
  const proposal = await loadProposal(params.proposalId, user._id, EDIT_ROLES);
  if (proposal.status === "rejected") throw new HttpError(409, "This plan was dismissed");

  const requested = body.activityIds ? new Set(body.activityIds) : null;
  const alreadyAccepted = new Set(proposal.acceptedActivityIds.map(String));
  const touchedDays = new Map<string, unknown>();
  const accepted: Types.ObjectId[] = [];

  for (const day of proposal.days) {
    for (const activity of day.activities) {
      const activityId = String(activity._id);
      if (alreadyAccepted.has(activityId) || (requested && !requested.has(activityId))) continue;

      // The clientRef makes a retried or repeated accept return the existing activity.
      const { dayPlan } = await addActivityToDay({
        tripId: proposal.trip,
        date: day.date,
        section: activity.section || "Plan",
        activity: {
          title: activity.title,
          time: activity.time ?? undefined,
          type: activity.type,
          notes: activity.notes,
          location: [activity.place?.name, activity.place?.address].filter(Boolean).join(", ") || undefined,
          place: activity.place
            ? {
                placeId: activity.place.placeId ?? undefined,
                name: activity.place.name ?? undefined,
                address: activity.place.address ?? undefined,
                lat: activity.place.lat ?? undefined,
                lng: activity.place.lng ?? undefined,
                fetchedAt: activity.place.fetchedAt ?? undefined,
              }
            : undefined,
          estCost: activity.estCostPerPerson,
          durationMin: activity.durationMin ?? undefined,
          source: "ai",
          clientRef: `${String(proposal._id)}:${activityId}`,
        },
      });
      touchedDays.set(String(dayPlan._id), dayPlan);
      accepted.push(activity._id);
    }
  }

  if (accepted.length) {
    proposal.acceptedActivityIds.push(...accepted);
    proposal.decisions.push({ by: user._id, action: "accept", activityIds: accepted });
    const total = proposal.days.reduce((count, day) => count + day.activities.length, 0);
    proposal.status = proposal.acceptedActivityIds.length >= total ? "accepted" : "partially_accepted";
    await proposal.save();

    await bumpRevisionFor(req, proposal.trip, "itinerary");

    const io = socketServer(req);
    if (io) {
      for (const dayPlan of touchedDays.values()) {
        io.to(String(proposal.trip)).emit("activity_added", dayPlan);
      }
    }
  }

  return success({ proposal: publicProposal(proposal), added: accepted.length });
});

// POST /api/ai/proposals/:proposalId/reject
export const rejectProposal = handle(aiRoutes.rejectProposal, async ({ params }, req) => {
  const user = currentUser(req);
  const proposal = await loadProposal(params.proposalId, user._id, EDIT_ROLES);
  if (proposal.status === "accepted") throw new HttpError(409, "This plan is already on the itinerary");

  proposal.status = "rejected";
  proposal.decisions.push({ by: user._id, action: "reject", activityIds: [] });
  await proposal.save();
  return success(publicProposal(proposal));
});
