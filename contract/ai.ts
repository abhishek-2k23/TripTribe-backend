// contract/ai.ts — AI features: assistant threads, background jobs (chat, packing list, receipt
// scan, trip plan) and itinerary proposals.
//
// Every action that calls Claude is a background job: the route answers 202 with a job id and the
// client polls `GET /ai/jobs/:jobId` for progress and the result. Error bodies on these routes carry
// a `code` (INSUFFICIENT_CREDITS with `needed`/`available`, REPLY_IN_PROGRESS, PLAN_IN_PROGRESS,
// AI_NOT_CONFIGURED, PLANNER_NOT_CONFIGURED, AI_UNAVAILABLE).

import { z } from "zod";

import { Acknowledged, Id, IsoDateTime, ok, route } from "./http.ts";
import { ActivityType } from "./itinerary.ts";
import { ActivityPlace } from "./places.ts";
import { BudgetCategories, BudgetCategory } from "./trips.ts";

/* ------------------------------------------------------------------ *
 * Request fields
 * ------------------------------------------------------------------ */

const OBJECT_ID = /^[a-f\d]{24}$/i;

/** A required id in a body, query or path, with a message naming what it is. */
const idOf = (what: string) =>
  z
    .string({ error: `${what}Id is required` })
    .min(1, `${what}Id is required`)
    .regex(OBJECT_ID, `Invalid ${what} id`);

/** An optional id: absent, null or "" all mean "none". */
const optionalIdOf = (what: string) =>
  z
    .string()
    .regex(/^([a-f\d]{24})?$/i, `Invalid ${what} id`)
    .nullish()
    .transform((value) => value || undefined);

/**
 * An optional free-text field that was ignored, not rejected, when it wasn't a string. Kept that
 * way so older clients sending something odd still work.
 */
const lenientText = () => z.string().optional().catch(undefined);

export const MAX_CHAT_MESSAGE_LENGTH = 4000;
export const MAX_PLAN_REQUEST_LENGTH = 2000;

/* ------------------------------------------------------------------ *
 * Status
 * ------------------------------------------------------------------ */

export const AiJobRunner = z.enum(["inngest", "inline"]);
export type AiJobRunner = z.infer<typeof AiJobRunner>;

export const PlanPricing = z.object({
  baseCredits: z.number(),
  baseDays: z.number(),
  extraDayCredits: z.number(),
  maxDays: z.number(),
});
export type PlanPricing = z.infer<typeof PlanPricing>;

export const AiStatus = z.object({
  ai: z.boolean(),
  planner: z.object({ available: z.boolean(), reason: z.string().nullable() }),
  jobRunner: AiJobRunner,
  /** Credits per action; a plan costs `baseCredits` up to `baseDays`, plus `extraDayCredits` per extra day. */
  costs: z.object({ chat: z.number(), receipt: z.number(), packing: z.number(), plan: PlanPricing }),
});
export type AiStatus = z.infer<typeof AiStatus>;

/* ------------------------------------------------------------------ *
 * Shared result pieces
 * ------------------------------------------------------------------ */

/** One day of a weather outlook. `source: "unavailable"` days carry only `date` and `source`. */
export const AiWeatherDay = z.object({
  /** `YYYY-MM-DD`. */
  date: z.string(),
  /** `typical` is the same dates last year, for trips beyond the forecast window. */
  source: z.enum(["forecast", "typical", "observed", "unavailable"]),
  summary: z.string().nullish(),
  tempMaxC: z.number().nullish(),
  tempMinC: z.number().nullish(),
  precipitationMm: z.number().nullish(),
  rainChancePct: z.number().nullish(),
  severe: z.boolean().nullish(),
});
export type AiWeatherDay = z.infer<typeof AiWeatherDay>;

/** Computed in code from the proposal's per-person activity costs, not written by the model. */
export const BudgetEstimate = z.object({
  currency: z.string(),
  partySize: z.number(),
  perPerson: z.number(),
  total: z.number(),
  byCategory: BudgetCategories,
  tripBudgetTotal: z.number(),
  overBudget: z.boolean(),
  note: z.string(),
});
export type BudgetEstimate = z.infer<typeof BudgetEstimate>;

/* ------------------------------------------------------------------ *
 * Jobs
 * ------------------------------------------------------------------ */

export const AI_JOB_KINDS = ["chat", "packing", "receipt", "plan"] as const;
export const AiJobKind = z.enum(AI_JOB_KINDS);
export type AiJobKind = z.infer<typeof AiJobKind>;

export const AI_JOB_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export const AiJobStatus = z.enum(AI_JOB_STATUSES);
export type AiJobStatus = z.infer<typeof AiJobStatus>;

export const AI_STEP_STATUSES = ["pending", "running", "done", "skipped", "failed"] as const;
export const AiStepStatus = z.enum(AI_STEP_STATUSES);
export type AiStepStatus = z.infer<typeof AiStepStatus>;

export const FundedBy = z.enum(["user", "pool"]);
export type FundedBy = z.infer<typeof FundedBy>;

export const AiJobStep = z.object({
  key: z.string(),
  label: z.string().nullish(),
  status: AiStepStatus,
  startedAt: IsoDateTime.nullish(),
  finishedAt: IsoDateTime.nullish(),
});
export type AiJobStep = z.infer<typeof AiJobStep>;

/** `message` is written to be shown as-is. */
export const AiJobError = z.object({ code: z.string(), message: z.string() });
export type AiJobError = z.infer<typeof AiJobError>;

/** A chat job's result. The reply is also saved to the thread. */
export const ChatResult = z.object({
  threadId: Id,
  messageId: Id,
  reply: z.string(),
  suggestions: z.array(z.string()),
});
export type ChatResult = z.infer<typeof ChatResult>;

export const PackingSuggestion = z.object({ title: z.string(), reason: z.string() });
export type PackingSuggestion = z.infer<typeof PackingSuggestion>;

/** Suggestions only, excluding what's already on the checklist; nothing is added to it. */
export const PackingResult = z.object({
  tripId: Id,
  categories: z.array(z.object({ name: z.string(), items: z.array(PackingSuggestion) })),
  weather: z.array(AiWeatherDay),
});
export type PackingResult = z.infer<typeof PackingResult>;

/** A draft for the Add Expense sheet. No expense is created. */
export const ReceiptDraft = z.object({
  title: z.string(),
  amount: z.number().nullable(),
  /** ISO 4217, as printed on the receipt. */
  currency: z.string().nullable(),
  tripCurrency: z.string().nullable(),
  currencyMismatch: z.boolean(),
  category: BudgetCategory,
  description: z.string(),
  merchant: z.string().nullable(),
  /** `YYYY-MM-DD`. */
  date: z.string().nullable(),
  subtotal: z.number().nullable(),
  tax: z.number().nullable(),
  /** What couldn't be read on the photo. */
  unreadable: z.array(z.string()),
});
export type ReceiptDraft = z.infer<typeof ReceiptDraft>;

export const ReceiptResult = z.object({ tripId: Id.nullable(), draft: ReceiptDraft });
export type ReceiptResult = z.infer<typeof ReceiptResult>;

/** Review it with `GET /ai/proposals/:proposalId`. */
export const PlanResult = z.object({ tripId: Id, proposalId: Id });
export type PlanResult = z.infer<typeof PlanResult>;

/** What a succeeded job produced, by kind. */
export type AiJobResult = ChatResult | PackingResult | ReceiptResult | PlanResult;

const jobFields = {
  _id: Id,
  status: AiJobStatus,
  cost: z.number(),
  trip: Id.nullable(),
  thread: Id.nullable(),
  proposal: Id.nullable(),
  steps: z.array(AiJobStep),
  error: AiJobError.nullable(),
  cancelRequested: z.boolean(),
  createdAt: IsoDateTime,
  startedAt: IsoDateTime.nullable(),
  finishedAt: IsoDateTime.nullable(),
};

/** A job and, once it has succeeded, its result. Narrow on `kind` for the result's shape. */
export const AiJob = z.discriminatedUnion("kind", [
  z.object({ ...jobFields, kind: z.literal("chat"), result: ChatResult.nullable() }),
  z.object({ ...jobFields, kind: z.literal("packing"), result: PackingResult.nullable() }),
  z.object({ ...jobFields, kind: z.literal("receipt"), result: ReceiptResult.nullable() }),
  z.object({ ...jobFields, kind: z.literal("plan"), result: PlanResult.nullable() }),
]);
export type AiJob = z.infer<typeof AiJob>;

/** The 202 body of every job-starting route. */
export const AiJobStarted = z.object({
  jobId: Id,
  cost: z.number(),
  /** `pool` when the trip's shared credit pool paid. */
  fundedBy: FundedBy,
});
export type AiJobStarted = z.infer<typeof AiJobStarted>;

export const AiChatStarted = AiJobStarted.extend({ threadId: Id, messageId: Id });
export type AiChatStarted = z.infer<typeof AiChatStarted>;

/* ------------------------------------------------------------------ *
 * Threads
 * ------------------------------------------------------------------ */

export const AiThread = z.object({
  _id: Id,
  user: Id,
  trip: Id.nullish(),
  title: z.string(),
  lastMessageAt: IsoDateTime.nullish(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type AiThread = z.infer<typeof AiThread>;

export const AiMessageRole = z.enum(["user", "assistant"]);
export type AiMessageRole = z.infer<typeof AiMessageRole>;

export const AiMessage = z.object({
  _id: Id,
  thread: Id,
  user: Id,
  role: AiMessageRole,
  content: z.string(),
  /** Follow-up questions the assistant offers; empty on the user's own messages. */
  suggestions: z.array(z.string()),
  job: Id.nullish(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type AiMessage = z.infer<typeof AiMessage>;

export const AiThreadDetail = z.object({
  thread: AiThread,
  messages: z.array(AiMessage),
  /** The reply still being written, if the client left before it finished. */
  activeJob: AiJob.nullable(),
});
export type AiThreadDetail = z.infer<typeof AiThreadDetail>;

export const CreateThreadBody = z.object({
  /** Links the conversation to a trip you're a member of, which gives the assistant its details. */
  tripId: optionalIdOf("trip"),
  /** Defaults to "Planning <trip>" or "New conversation"; trimmed to 80 characters. */
  title: lenientText(),
});
export type CreateThreadBody = z.input<typeof CreateThreadBody>;

export const ListThreadsQuery = z.object({ tripId: optionalIdOf("trip") });
export type ListThreadsQuery = z.input<typeof ListThreadsQuery>;

export const ChatBody = z.object({
  message: z
    .string({ error: "message is required" })
    .trim()
    .min(1, "message is required")
    .max(MAX_CHAT_MESSAGE_LENGTH, `Keep messages under ${MAX_CHAT_MESSAGE_LENGTH} characters`),
  /** Omit to start a new conversation. */
  threadId: optionalIdOf("thread"),
  /** For a new conversation: the trip it's about. Ignored with `threadId`. */
  tripId: optionalIdOf("trip"),
});
export type ChatBody = z.input<typeof ChatBody>;

/* ------------------------------------------------------------------ *
 * Packing, receipts, plans
 * ------------------------------------------------------------------ */

export const PackingListBody = z.object({ tripId: idOf("trip") });
export type PackingListBody = z.input<typeof PackingListBody>;

/**
 * The text fields of `POST /ai/receipt`, sent as multipart/form-data alongside the photo in an
 * `image` part (JPEG, PNG, WebP or GIF, up to 5 MB).
 */
export const ReceiptScanFields = z.object({ tripId: optionalIdOf("trip") });
export type ReceiptScanFields = z.input<typeof ReceiptScanFields>;

export const PlanBody = z.object({
  /** What the group wants, in their words. Optional. */
  request: lenientText().pipe(
    z
      .string()
      .trim()
      .max(MAX_PLAN_REQUEST_LENGTH, `Keep the request under ${MAX_PLAN_REQUEST_LENGTH} characters`)
      .optional(),
  ),
  tripId: idOf("trip"),
});
export type PlanBody = z.input<typeof PlanBody>;

export const TripPlansQuery = z.object({ tripId: idOf("trip") });
export type TripPlansQuery = z.input<typeof TripPlansQuery>;

/* ------------------------------------------------------------------ *
 * Proposals
 * ------------------------------------------------------------------ */

export const ProposalStatus = z.enum(["pending", "partially_accepted", "accepted", "rejected"]);
export type ProposalStatus = z.infer<typeof ProposalStatus>;

/** Where a proposed activity is, as it was when the plan was drafted. */
export const ProposalPlace = ActivityPlace.pick({ placeId: true, name: true, address: true, lat: true, lng: true });
export type ProposalPlace = z.infer<typeof ProposalPlace>;

export const ProposedActivity = z.object({
  /** Pass these to accept. */
  _id: Id,
  placeId: z.string(),
  title: z.string(),
  section: z.string().nullish(),
  /** `HH:mm`. */
  time: z.string().nullish(),
  type: ActivityType,
  estCostPerPerson: z.number(),
  durationMin: z.number().nullish(),
  notes: z.string().nullish(),
  /** Driving minutes from the previous stop, when known. */
  travelFromPreviousMin: z.number().nullish(),
  place: ProposalPlace.nullish(),
});
export type ProposedActivity = z.infer<typeof ProposedActivity>;

export const ProposedDay = z.object({
  /** `YYYY-MM-DD`. */
  date: z.string(),
  title: z.string().nullish(),
  activities: z.array(ProposedActivity),
});
export type ProposedDay = z.infer<typeof ProposedDay>;

export const ProposalDecision = z.object({
  by: Id,
  action: z.enum(["accept", "reject"]),
  activityIds: z.array(Id),
  at: IsoDateTime.nullish(),
});
export type ProposalDecision = z.infer<typeof ProposalDecision>;

export const ItineraryProposal = z.object({
  _id: Id,
  trip: Id,
  job: Id.nullish(),
  createdBy: Id,
  request: z.string(),
  summary: z.string(),
  pace: z.string().nullish(),
  days: z.array(ProposedDay),
  /** What the candidate places couldn't cover. */
  gaps: z.array(z.string()),
  /** Checks that still failed after repair, per day. */
  warnings: z.array(z.object({ date: z.string().nullish(), messages: z.array(z.string()) })),
  weather: z.array(AiWeatherDay),
  budgetEstimate: BudgetEstimate.nullable(),
  status: ProposalStatus,
  acceptedActivityIds: z.array(Id),
  decisions: z.array(ProposalDecision),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ItineraryProposal = z.infer<typeof ItineraryProposal>;

export const ProposalSummary = z.object({
  _id: Id,
  status: ProposalStatus,
  summary: z.string(),
  request: z.string(),
  createdBy: Id,
  createdAt: IsoDateTime,
  activityCount: z.number().int(),
  acceptedCount: z.number().int(),
});
export type ProposalSummary = z.infer<typeof ProposalSummary>;

/** A plan job someone else started: members see that it's on the way, not its steps. */
export const OthersPlanJob = z.object({
  _id: Id,
  kind: z.literal("plan"),
  status: AiJobStatus,
  mine: z.literal(false),
});
export type OthersPlanJob = z.infer<typeof OthersPlanJob>;

export const TripPlans = z.object({
  /** The plan being built: the full job for whoever requested it, a stub for everyone else. */
  activeJob: z.union([AiJob, OthersPlanJob]).nullable(),
  /** The 10 newest. */
  proposals: z.array(ProposalSummary),
});
export type TripPlans = z.infer<typeof TripPlans>;

export const AcceptProposalBody = z.object({
  /** Omit to accept everything not yet accepted. */
  activityIds: z.array(z.string()).optional(),
});
export type AcceptProposalBody = z.input<typeof AcceptProposalBody>;

export const AcceptedProposal = z.object({
  proposal: ItineraryProposal,
  /** Activities written to the itinerary by this call. */
  added: z.number().int(),
});
export type AcceptedProposal = z.infer<typeof AcceptedProposal>;

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

const ThreadParams = z.object({ threadId: idOf("thread") });
const JobParams = z.object({ jobId: idOf("job") });
const ProposalParams = z.object({ proposalId: idOf("proposal") });

export const aiRoutes = {
  /** Which AI features this server has, its job runner and the credit costs. */
  status: route({ method: "GET", path: "/ai/status", response: ok(AiStatus) }),

  /** 201. 503 AI_NOT_CONFIGURED without an Anthropic key. */
  createThread: route({ method: "POST", path: "/ai/threads", body: CreateThreadBody, response: ok(AiThread) }),
  /** Your 50 most recent conversations. */
  listThreads: route({
    method: "GET",
    path: "/ai/threads",
    query: ListThreadsQuery,
    response: z.object({ success: z.literal(true), count: z.number().int(), data: z.array(AiThread) }),
  }),
  /** The thread, its last 200 messages and the reply still being written, if any. */
  threadMessages: route({
    method: "GET",
    path: "/ai/threads/:threadId/messages",
    params: ThreadParams,
    response: ok(AiThreadDetail),
  }),
  /** Your own conversations only (404 otherwise); 409 while a reply is being written. */
  deleteThread: route({ method: "DELETE", path: "/ai/threads/:threadId", params: ThreadParams, response: Acknowledged }),

  /** 202, 1 credit. 409 REPLY_IN_PROGRESS while the thread's previous reply is being written. */
  chat: route({ method: "POST", path: "/ai/chat", body: ChatBody, response: ok(AiChatStarted) }),
  /** 202, 2 credits. Any member. */
  packingList: route({ method: "POST", path: "/ai/packing-list", body: PackingListBody, response: ok(AiJobStarted) }),
  /** 202, 1 credit. Fields: `ReceiptScanFields`; 413 for a photo over 5 MB. */
  receipt: route({
    method: "POST",
    path: "/ai/receipt",
    multipart: { file: "image", fields: ReceiptScanFields },
    response: ok(AiJobStarted),
  }),
  /**
   * 202. Owner or editor; credits scale with trip length. 503 PLANNER_NOT_CONFIGURED without Google
   * Maps, 409 PLAN_IN_PROGRESS while one is being built.
   */
  plan: route({ method: "POST", path: "/ai/plan", body: PlanBody, response: ok(AiJobStarted) }),
  /** Any member. */
  plans: route({ method: "GET", path: "/ai/plans", query: TripPlansQuery, response: ok(TripPlans) }),

  /** Jobs you started. */
  job: route({ method: "GET", path: "/ai/jobs/:jobId", params: JobParams, response: ok(AiJob) }),
  /** 202; stops at the next step and refunds. 409 once it has finished. */
  cancelJob: route({ method: "POST", path: "/ai/jobs/:jobId/cancel", params: JobParams, response: ok(AiJob) }),

  /** Any member of the proposal's trip. */
  proposal: route({
    method: "GET",
    path: "/ai/proposals/:proposalId",
    params: ProposalParams,
    response: ok(ItineraryProposal),
  }),
  /** Owner or editor. Idempotent per activity; emits `activity_added` per affected day. */
  acceptProposal: route({
    method: "POST",
    path: "/ai/proposals/:proposalId/accept",
    params: ProposalParams,
    body: AcceptProposalBody,
    response: ok(AcceptedProposal),
  }),
  /** Owner or editor. */
  rejectProposal: route({
    method: "POST",
    path: "/ai/proposals/:proposalId/reject",
    params: ProposalParams,
    response: ok(ItineraryProposal),
  }),
};
