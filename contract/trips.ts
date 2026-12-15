// contract/trips.ts — trips, membership and budgets.

import { z } from "zod";

import { Id, IsoDateTime, ok, ref, route } from "./http.ts";
import { TripPlace, TripTheme } from "./places.ts";
import { UserSummary } from "./users.ts";

export const TripRole = z.enum(["owner", "editor", "viewer"]);
export type TripRole = z.infer<typeof TripRole>;

export const TripSource = z.enum(["manual", "ai", "template"]);
export type TripSource = z.infer<typeof TripSource>;

export const TripImage = z.object({
  url: z.string().nullish(),
  public_id: z.string().nullish(),
});
export type TripImage = z.infer<typeof TripImage>;

export const TripMember = z.object({
  user: ref(UserSummary),
  role: TripRole,
  joinedAt: IsoDateTime,
});
export type TripMember = z.infer<typeof TripMember>;

export const BUDGET_CATEGORIES = ["Food", "Transport", "Activities", "Hotel", "Shopping", "Other"] as const;
export const BudgetCategory = z.enum(BUDGET_CATEGORIES);
export type BudgetCategory = z.infer<typeof BudgetCategory>;

export const BudgetCategories = z.object({
  Food: z.number(),
  Transport: z.number(),
  Activities: z.number(),
  Hotel: z.number(),
  Shopping: z.number(),
  Other: z.number(),
});
export type BudgetCategories = z.infer<typeof BudgetCategories>;

export const Budget = z.object({
  total: z.number(),
  currency: z.string(),
  categories: BudgetCategories,
});
export type Budget = z.infer<typeof Budget>;

export const Trip = z.object({
  _id: Id,
  name: z.string(),
  location: z.string(),
  description: z.string().nullish(),
  image: TripImage.nullish(),
  /** 8 lowercase hex characters; share it to invite people. */
  inviteCode: z.string(),
  members: z.array(TripMember),
  startDate: IsoDateTime,
  endDate: IsoDateTime,
  budget: Budget,
  createdBy: ref(UserSummary),
  /** Resolved from `location` by the server, lazily. */
  place: TripPlace.nullish(),
  /** Archetype for adaptive theming, derived on the server. */
  theme: TripTheme.nullish(),
  source: TripSource.nullish(),
  templateRef: Id.nullish(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Trip = z.infer<typeof Trip>;

/* ------------------------------------------------------------------ *
 * Request bodies
 * ------------------------------------------------------------------ */

/** A calendar date or timestamp as a string (`2027-01-10`, or an ISO date-time). */
const dateInput = (label: string) =>
  z
    .string({ error: `${label} is required.` })
    .min(1, `${label} is required.`)
    .refine((value) => !Number.isNaN(Date.parse(value)), `${label} isn't a valid date.`)
    .transform((value) => new Date(value));

/** `POST /trips/create`. Note `name` + `image` (the update below says `tripName` + `coverImage`). */
export const CreateTripBody = z
  .object({
    name: z.string({ error: "Name is required." }).trim().min(1, "Name is required."),
    location: z.string({ error: "Location is required." }).trim().min(1, "Location is required."),
    description: z.string().nullish(),
    /** The web sends `{ url: "" }` when no cover was chosen. */
    image: z.object(
      { url: z.string().nullish(), public_id: z.string().nullish() },
      { error: "Cover image is required." },
    ),
    startDate: dateInput("Start date"),
    endDate: dateInput("End date"),
  })
  .refine((body) => body.endDate >= body.startDate, "End date cannot be before start date");
export type CreateTripBody = z.input<typeof CreateTripBody>;

export const JoinTripBody = z.object({
  inviteCode: z.string({ error: "Enter an invite code." }).trim().min(1, "Enter an invite code."),
});
export type JoinTripBody = z.input<typeof JoinTripBody>;

/**
 * A roster entry in `UpdateTripBody.members`: the user's id as `_id` (web, mobile) or `user`
 * (an id or a populated user). The server reads it as `{ user, role }`; `role` defaults to viewer.
 */
export const TripMemberInput = z
  .object({
    _id: Id.optional(),
    user: ref(z.looseObject({ _id: Id })).optional(),
    role: TripRole.optional(),
  })
  .transform((member, ctx) => {
    const user = member._id ?? (typeof member.user === "string" ? member.user : member.user?._id);
    if (user === undefined) {
      ctx.addIssue({ code: "custom", message: "Each member needs a user id." });
      return z.NEVER;
    }
    return { user, role: member.role ?? "viewer" };
  });
export type TripMemberInput = z.input<typeof TripMemberInput>;

/**
 * `PUT /trips/:tripId` — a partial update: only fields present are written, and at least one must be.
 * Note `tripName` + `coverImage` (`name` is accepted too). A non-empty `members` array replaces the
 * whole roster; an empty one is ignored. A `null` date is ignored.
 */
export const UpdateTripBody = z.object({
  tripName: z.string().trim().min(1, "Trip name can't be empty.").optional(),
  name: z.string().trim().min(1, "Trip name can't be empty.").optional(),
  description: z.string().nullish(),
  startDate: dateInput("Start date").nullish(),
  endDate: dateInput("End date").nullish(),
  members: z.array(TripMemberInput).nullish(),
  coverImage: z.object({ url: z.string().nullish(), public_id: z.string().nullish() }).nullish(),
  place: TripPlace.nullish(),
  theme: TripTheme.nullish(),
});
export type UpdateTripBody = z.input<typeof UpdateTripBody>;

export const UpdateMemberRoleBody = z.object({
  userId: z.string({ error: "Choose a member." }).regex(/^[a-f\d]{24}$/i, "Choose a member."),
  role: z.enum(TripRole.options, { error: "Role must be owner, editor or viewer." }),
});
export type UpdateMemberRoleBody = z.input<typeof UpdateMemberRoleBody>;

const budgetAmount = z.number({ error: "Budget amounts must be numbers." }).min(0, "Budget amounts can't be negative.");

/** `PATCH /trips/:tripId/budget`. `categories`, when sent, replaces the whole map. */
export const UpdateBudgetBody = z.object({
  total: budgetAmount.optional(),
  categories: z
    .object({
      Food: budgetAmount,
      Transport: budgetAmount,
      Activities: budgetAmount,
      Hotel: budgetAmount,
      Shopping: budgetAmount,
      Other: budgetAmount,
    })
    .optional(),
});
export type UpdateBudgetBody = z.input<typeof UpdateBudgetBody>;

/* ------------------------------------------------------------------ *
 * Credit pools (ai-plan §8.3)
 * ------------------------------------------------------------------ */

export const MAX_POOL_TRANSFER = 100_000;

export const CreditPoolReason = z.enum([
  "grant",
  "expire",
  "hold",
  "refund",
  "purchase",
  "revoke",
  "pool_allocate",
  "pool_withdraw",
  "adjustment",
]);
export type CreditPoolReason = z.infer<typeof CreditPoolReason>;

/** One movement in or out of a trip's pool. `user` is who funded or spent it. */
export const CreditPoolEntry = z.object({
  _id: Id,
  user: z.object({ _id: Id, name: z.string().nullish(), imageUrl: z.string().nullish() }).nullish(),
  delta: z.number(),
  reason: CreditPoolReason,
  job: Id.nullish(),
  createdAt: IsoDateTime,
});
export type CreditPoolEntry = z.infer<typeof CreditPoolEntry>;

/** `GET /trips/:tripId/credit-pool`. */
export const CreditPool = z.object({
  balance: z.number(),
  /** The latest 30 movements, newest first. */
  entries: z.array(CreditPoolEntry),
  /** You're an owner or editor: your AI work on this trip spends the pool first. */
  canSpend: z.boolean(),
  /** You're the owner: you can add or take back credits. */
  canManage: z.boolean(),
});
export type CreditPool = z.infer<typeof CreditPool>;

export const MoveCreditPoolBody = z.object({
  action: z.enum(["allocate", "withdraw"], { error: "action must be allocate or withdraw" }),
  amount: z
    .number({ error: "amount must be a whole number of credits" })
    .int("amount must be a whole number of credits")
    .min(1, "amount must be a whole number of credits")
    .max(MAX_POOL_TRANSFER, "amount must be a whole number of credits"),
  /** Makes a retried request move the credits once. */
  requestId: z
    .string({ error: "requestId is required, so a retry can't move credits twice" })
    .max(100, "requestId is required, so a retry can't move credits twice")
    .trim()
    .min(1, "requestId is required, so a retry can't move credits twice"),
});
export type MoveCreditPoolBody = z.input<typeof MoveCreditPoolBody>;

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

export const tripRoutes = {
  /** 201. Returns the trip with `createdBy` and `members.user` populated. */
  create: route({ method: "POST", path: "/trips/create", body: CreateTripBody, response: ok(Trip) }),
  /** Joins as `viewer`; 404 for an unknown code, 400 when already a member. Populated trip. */
  join: route({ method: "POST", path: "/trips/join", body: JoinTripBody, response: ok(Trip) }),
  /** Every trip the user is a member of, newest first, populated. */
  myTrips: route({
    method: "GET",
    path: "/trips/my-trips",
    response: z.object({ success: z.literal(true), count: z.number().int(), data: z.array(Trip) }),
  }),
  /** Trip member. Populated trip. */
  get: route({ method: "GET", path: "/trips/:tripId", response: ok(Trip) }),
  /** Owner or editor. Returns the trip with `members.user` populated. */
  update: route({
    method: "PUT",
    path: "/trips/:tripId",
    body: UpdateTripBody,
    response: z.object({ success: z.literal(true), message: z.string(), data: Trip }),
  }),
  /** Owner only. 404 when `userId` isn't a member. Returns the unpopulated trip. */
  setRole: route({ method: "PATCH", path: "/trips/:tripId/role", body: UpdateMemberRoleBody, response: ok(Trip) }),
  /** Owner or editor. Returns the trip's budget. */
  setBudget: route({
    method: "PATCH",
    path: "/trips/:tripId/budget",
    body: UpdateBudgetBody,
    response: z.object({ success: z.literal(true), message: z.string(), data: Budget }),
  }),
  /** Trip member. */
  creditPool: route({ method: "GET", path: "/trips/:tripId/credit-pool", response: ok(CreditPool) }),
  /** Owner only. 402 when the owner hasn't enough purchased credits; 400 when the pool hasn't enough. */
  moveCreditPool: route({
    method: "POST",
    path: "/trips/:tripId/credit-pool",
    body: MoveCreditPoolBody,
    response: ok(z.object({ balance: z.number() })),
  }),
};
