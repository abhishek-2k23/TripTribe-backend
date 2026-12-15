// contract/credits.ts — AI credits: the signed-in user's balance and ledger, and the RevenueCat
// webhook that turns store purchases into credits.

import { z } from "zod";

import { Id, IsoDateTime, ok, route } from "./http.ts";

/**
 * `free`: the monthly grant, expires each month. `sub`: from the monthly subscription, rolls over
 * up to a cap. `paid`: credit packs, never expire. `pool`: a trip's shared pool.
 */
export const CREDIT_BUCKETS = ["free", "sub", "paid", "pool"] as const;
export const CreditBucket = z.enum(CREDIT_BUCKETS);
export type CreditBucket = z.infer<typeof CreditBucket>;

export const CREDIT_REASONS = [
  "grant",
  "expire",
  "hold",
  "refund",
  "purchase",
  "revoke",
  "pool_allocate",
  "pool_withdraw",
  "adjustment",
] as const;
export const CreditReason = z.enum(CREDIT_REASONS);
export type CreditReason = z.infer<typeof CreditReason>;

/** The signed-in user's own credits (never including trip pools). */
export const CreditBalance = z.object({
  free: z.number(),
  /** From the monthly subscription; rolls over up to twice the monthly amount. */
  subscription: z.number(),
  paid: z.number(),
  total: z.number(),
  monthlyFreeCredits: z.number(),
  /** Start of next month (UTC), when unused free credits expire and new ones are granted. */
  freeResetsAt: IsoDateTime,
});
export type CreditBalance = z.infer<typeof CreditBalance>;

export const CreditLedgerEntry = z.object({
  _id: Id,
  /** Never `pool` here: pool rows belong to the trip's pool. */
  bucket: CreditBucket,
  delta: z.number(),
  reason: CreditReason,
  /** The AI job a hold or refund was for. */
  job: Id.nullish(),
  /** Pool transfers name the trip. */
  trip: Id.nullish(),
  productId: z.string().nullish(),
  note: z.string().nullish(),
  createdAt: IsoDateTime,
});
export type CreditLedgerEntry = z.infer<typeof CreditLedgerEntry>;

/** `GET /credits/ledger`: the newest 100 entries. */
export const CreditLedgerList = z.object({
  success: z.literal(true),
  count: z.number().int(),
  data: z.array(CreditLedgerEntry),
});
export type CreditLedgerList = z.infer<typeof CreditLedgerList>;

/**
 * A RevenueCat webhook event, reduced to the fields the server reads. RevenueCat adds fields and
 * sends nulls freely, so unknown fields pass through and a field of an unexpected type reads as
 * absent rather than failing the request (which would make RevenueCat retry forever).
 */
const lenientString = z.string().nullish().catch(null);

export const RevenueCatEvent = z.looseObject(
  {
    type: z.string({ error: "No event" }).min(1, "No event"),
    id: lenientString,
    product_id: lenientString,
    app_user_id: lenientString,
    original_app_user_id: lenientString,
    aliases: z.array(z.unknown()).nullish().catch(null),
    transaction_id: lenientString,
    environment: lenientString,
    cancel_reason: lenientString,
  },
  { error: "No event" },
);
export type RevenueCatEvent = z.infer<typeof RevenueCatEvent>;

export const RevenueCatWebhookBody = z.looseObject({ event: RevenueCatEvent });
export type RevenueCatWebhookBody = z.input<typeof RevenueCatWebhookBody>;

/** What the webhook did. Everything handled or deliberately ignored is a 200, so RevenueCat stops retrying. */
export const PurchaseWebhookResult = z.object({
  success: z.literal(true),
  handled: z.enum(["test", "unknown_product", "unknown_user", "duplicate", "granted", "revoked", "ignored"]),
  /** Credits granted or revoked. */
  credits: z.number().optional(),
});
export type PurchaseWebhookResult = z.infer<typeof PurchaseWebhookResult>;

export const creditRoutes = {
  /** Also writes this month's free grant if it hasn't been written yet. */
  balance: route({ method: "GET", path: "/credits/balance", response: ok(CreditBalance) }),
  ledger: route({ method: "GET", path: "/credits/ledger", response: CreditLedgerList }),
  /**
   * RevenueCat's webhook, not called by the apps. Authenticated by the shared `Authorization`
   * header configured in RevenueCat: 503 when the server has none configured, 401 when it doesn't
   * match, 400 "No event" without an event type.
   */
  grant: route({ method: "POST", path: "/credits/grant", body: RevenueCatWebhookBody, response: PurchaseWebhookResult }),
};
