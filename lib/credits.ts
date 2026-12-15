// lib/credits.ts
//
// Credits ledger mechanics (design.md D-040): reserve → commit → refund, plus store purchases and
// trip pools (ai-plan §8, Phase 14).
//
//  - Balances are the sum of ledger deltas per bucket. `free` is granted monthly and unused free
//    credits expire when the next month's grant is written; `sub` comes from the monthly
//    subscription and rolls over up to a cap; `paid` (credit packs) never expires.
//  - Starting a job reserves credits in the same transaction that creates the job — from the trip's
//    pool when one covers it, otherwise free first, then subscription, then paid. A succeeded job
//    keeps its hold; a failed or cancelled one is refunded to wherever it came from.
//  - Every entry has a unique idempotency key, so retries can't grant, hold, refund or purchase
//    twice. Purchases are keyed on the store's transaction id.
//  - Every write that depends on a balance first bumps a lock document (CreditAccount) for the user
//    or trip, so concurrent transactions conflict instead of both spending the same credits.

import mongoose, { type ClientSession, type Types } from "mongoose";

import { productFor } from "../config/products.ts";
import type { CreditBalance } from "../contract/credits.ts";
import CreditAccount from "../models/creditAccount.model.ts";
import CreditLedger, { type CreditBucket, type CreditReason } from "../models/creditLedger.model.ts";
import { FREE_MONTHLY_CREDITS } from "./ai/config.ts";
import { HttpError } from "./http.ts";

/** A user, trip or job id: an ObjectId, or its 24-hex string. */
export type IdLike = Types.ObjectId | string;

/**
 * 402: the user's own credits don't cover a job. Carries `statusCode`, `needed` and `available`
 * for callers that answer it themselves; thrown on, it answers `{ code: "INSUFFICIENT_CREDITS",
 * needed, available }`.
 */
export class InsufficientCreditsError extends HttpError {
  readonly statusCode = 402;
  readonly needed: number;
  readonly available: number;

  constructor(needed: number, available: number) {
    super(402, `This needs ${needed} credits and you have ${available}.`, {
      code: "INSUFFICIENT_CREDITS",
      needed,
      available,
    });
    this.name = "InsufficientCreditsError";
    this.needed = needed;
    this.available = available;
  }
}

/** A credit operation the client asked for that can't be done (`statusCode` 400, 402 or 422). */
export class CreditRequestError extends HttpError {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(statusCode, message);
    this.name = "CreditRequestError";
    this.statusCode = statusCode;
  }
}

/** One ledger row as written: what the inserts below create. */
interface LedgerEntryInput {
  user: IdLike;
  bucket: CreditBucket;
  delta: number;
  reason: CreditReason;
  idempotencyKey: string;
  job?: IdLike | null;
  trip?: IdLike | null;
  transactionId?: string;
  productId?: string | null;
  note?: string;
}

const monthOf = (date: Date): string => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;

export const nextResetAt = (now: Date = new Date()): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

/** A unique-index violation, from a single insert or from one of a bulk insert's writes. */
function isDuplicateKey(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === 11000) return true;
  if (!("writeErrors" in error) || !Array.isArray(error.writeErrors)) return false;
  return error.writeErrors.some(
    (e: unknown) => typeof e === "object" && e !== null && "code" in e && e.code === 11000,
  );
}

const oid = (id: IdLike): Types.ObjectId => new mongoose.Types.ObjectId(String(id));

/** Serializes balance-dependent writes for one user or one trip (see creditAccount.model.ts). */
const lock = (id: IdLike, session: ClientSession) =>
  CreditAccount.updateOne({ _id: id }, { $inc: { version: 1 } }, { upsert: true, session });

interface SumRow {
  _id: string | null;
  total: number;
}

export interface BucketBalances {
  free: number;
  sub: number;
  paid: number;
}

/** The user's own buckets, unclamped (a revoked purchase can leave one negative). */
export async function bucketBalances(userId: IdLike, session?: ClientSession | null): Promise<BucketBalances> {
  const pipeline = CreditLedger.aggregate<SumRow>([
    // Pool rows name the user who funded or spent them, but belong to the trip.
    { $match: { user: oid(userId), bucket: { $ne: "pool" } } },
    { $group: { _id: "$bucket", total: { $sum: "$delta" } } },
  ]);
  if (session) pipeline.session(session);
  const rows = await pipeline;
  const of = (bucket: CreditBucket) => rows.find((r) => r._id === bucket)?.total ?? 0;
  return { free: of("free"), sub: of("sub"), paid: of("paid") };
}

export async function poolBalance(tripId: IdLike, session?: ClientSession | null): Promise<number> {
  const pipeline = CreditLedger.aggregate<SumRow>([
    { $match: { trip: oid(tripId), bucket: "pool" } },
    { $group: { _id: null, total: { $sum: "$delta" } } },
  ]);
  if (session) pipeline.session(session);
  const [row] = await pipeline;
  return Math.max(0, row?.total ?? 0);
}

/** Writes this month's free grant (and expires last month's unused free credits) once per user per month. */
export async function ensureMonthlyGrant(userId: IdLike, now: Date = new Date()): Promise<void> {
  const month = monthOf(now);
  const grantKey = `grant:${userId}:${month}`;
  if (await CreditLedger.exists({ idempotencyKey: grantKey })) return;

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await lock(userId, session);
      if (await CreditLedger.exists({ idempotencyKey: grantKey }).session(session)) return;

      const { free } = await bucketBalances(userId, session);
      const entries: LedgerEntryInput[] = [];
      if (free > 0) {
        entries.push({
          user: userId,
          bucket: "free",
          delta: -free,
          reason: "expire",
          idempotencyKey: `expire:${userId}:${month}`,
          note: "Unused free credits from last month",
        });
      }
      entries.push({
        user: userId,
        bucket: "free",
        delta: FREE_MONTHLY_CREDITS,
        reason: "grant",
        idempotencyKey: grantKey,
        note: `Free credits for ${month}`,
      });
      await CreditLedger.insertMany(entries, { session, ordered: true });
    });
  } catch (error) {
    // Another request wrote the grant first.
    if (!isDuplicateKey(error)) throw error;
  } finally {
    await session.endSession();
  }
}

export interface Reservation {
  /** `pool`: the trip's pool paid the whole cost; the per-bucket amounts are then 0. */
  fundedBy: "pool" | "user";
  fromFree: number;
  fromSub: number;
  fromPaid: number;
}

/**
 * Places a hold for a job. Must run inside the caller's transaction.
 *
 * With `poolTripId` (the requester can spend the trip's pool), the pool pays when it covers the
 * whole cost; a pool is never mixed with personal credits for one job, so a refund is simple and
 * the group always knows which jobs it paid for. Throws InsufficientCreditsError (402).
 */
export async function reserveCredits({
  userId,
  jobId,
  amount,
  session,
  poolTripId = null,
}: {
  userId: IdLike;
  jobId: IdLike;
  amount: number;
  session: ClientSession;
  poolTripId?: IdLike | null;
}): Promise<Reservation> {
  if (poolTripId) {
    await lock(poolTripId, session);
    if ((await poolBalance(poolTripId, session)) >= amount) {
      const hold: LedgerEntryInput = {
        user: userId,
        trip: poolTripId,
        bucket: "pool",
        delta: -amount,
        reason: "hold",
        job: jobId,
        idempotencyKey: `hold:${jobId}:pool`,
      };
      await CreditLedger.create([hold], { session });
      return { fundedBy: "pool", fromFree: 0, fromSub: 0, fromPaid: 0 };
    }
  }

  await lock(userId, session);
  const balances = await bucketBalances(userId, session);
  const available: BucketBalances = {
    free: Math.max(0, balances.free),
    sub: Math.max(0, balances.sub),
    paid: Math.max(0, balances.paid),
  };
  const total = available.free + available.sub + available.paid;
  if (total < amount) throw new InsufficientCreditsError(amount, total);

  let remaining = amount;
  const taken: BucketBalances = { free: 0, sub: 0, paid: 0 };
  // Soonest to expire first: this month's free credits, then capped subscription credits, then packs.
  for (const bucket of ["free", "sub", "paid"] as const) {
    taken[bucket] = Math.min(available[bucket], remaining);
    remaining -= taken[bucket];
  }

  const entries: LedgerEntryInput[] = (["free", "sub", "paid"] as const)
    .filter((bucket) => taken[bucket] > 0)
    .map((bucket) => ({
      user: userId,
      bucket,
      delta: -taken[bucket],
      reason: "hold",
      job: jobId,
      idempotencyKey: `hold:${jobId}:${bucket}`,
    }));
  if (entries.length) await CreditLedger.insertMany(entries, { session, ordered: true });
  return { fundedBy: "user", fromFree: taken.free, fromSub: taken.sub, fromPaid: taken.paid };
}

/**
 * Returns a job's held credits to the buckets (or pool) they came from. Safe to call more than
 * once. Returns how many credits this call refunded.
 */
export async function refundJob(jobId: IdLike): Promise<number> {
  const holds = await CreditLedger.find({ job: jobId, reason: "hold" }).lean();
  let refunded = 0;
  for (const hold of holds) {
    try {
      const refund: LedgerEntryInput = {
        user: hold.user,
        bucket: hold.bucket,
        trip: hold.trip,
        delta: -hold.delta,
        reason: "refund",
        job: jobId,
        idempotencyKey: `refund:${jobId}:${hold.bucket}`,
      };
      await CreditLedger.create(refund);
      refunded += -hold.delta;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }
  return refunded;
}

/** The contract's CreditBalance before serialization. */
export type UserCreditBalance = Omit<CreditBalance, "freeResetsAt"> & { freeResetsAt: Date };

/**
 * The user's own credits, clamped at zero per bucket, after writing this month's free grant if
 * needed. `freeResetsAt` is a Date here and an ISO string on the wire.
 */
export async function getBalance(userId: IdLike): Promise<UserCreditBalance> {
  await ensureMonthlyGrant(userId);
  const { free, sub, paid } = await bucketBalances(userId);
  const clamp = (n: number) => Math.max(0, n);
  return {
    free: clamp(free),
    subscription: clamp(sub),
    paid: clamp(paid),
    total: clamp(free) + clamp(sub) + clamp(paid),
    monthlyFreeCredits: FREE_MONTHLY_CREDITS,
    freeResetsAt: nextResetAt(),
  };
}

/* Store purchases -------------------------------------------------------------------------------- */

/**
 * Grants what a store transaction bought (design.md D-041). Keyed on the store's transaction id,
 * so RevenueCat retrying a webhook, or sending the same purchase as two event types, grants once.
 * Throws CreditRequestError (422) for a product that isn't in config/products.ts.
 */
export async function grantPurchase({
  userId,
  productId,
  transactionId,
  environment,
}: {
  userId: IdLike;
  productId: string;
  transactionId: string;
  /** RevenueCat's `environment`; `SANDBOX` is noted on the entry. */
  environment?: string | null;
}): Promise<{ granted: number; duplicate: boolean }> {
  const product = productFor(productId);
  if (!product) throw new CreditRequestError(`Unknown product ${productId}`, 422);

  const idempotencyKey = `purchase:${transactionId}`;
  if (await CreditLedger.exists({ idempotencyKey })) return { granted: 0, duplicate: true };

  const session = await mongoose.startSession();
  let granted = 0;
  try {
    await session.withTransaction(async () => {
      await lock(userId, session);
      if (await CreditLedger.exists({ idempotencyKey }).session(session)) return;

      granted = product.credits;
      if (product.kind === "subscription") {
        // Top up to the rollover cap, never past it. A renewal that finds the bucket full still
        // writes a zero entry, so its transaction id is recorded as handled.
        const { sub } = await bucketBalances(userId, session);
        granted = Math.max(0, Math.min(product.credits, product.rolloverCap - Math.max(0, sub)));
      }

      const entry: LedgerEntryInput = {
        user: userId,
        bucket: product.kind === "subscription" ? "sub" : "paid",
        delta: granted,
        reason: "purchase",
        transactionId,
        productId,
        idempotencyKey,
        note: `${productId}${environment === "SANDBOX" ? " (sandbox)" : ""}`,
      };
      await CreditLedger.create([entry], { session });
    });
  } catch (error) {
    if (isDuplicateKey(error)) return { granted: 0, duplicate: true };
    throw error;
  } finally {
    await session.endSession();
  }
  return { granted, duplicate: false };
}

/**
 * Takes back a refunded purchase. When the credits were already spent, that bucket goes negative
 * and the next purchase into it makes up the difference first. Free monthly credits stay usable:
 * each bucket is spent only down to zero (reserveCredits).
 */
export async function revokePurchase(transactionId: string): Promise<{ revoked: number }> {
  const purchase = await CreditLedger.findOne({ idempotencyKey: `purchase:${transactionId}` }).lean();
  if (!purchase || purchase.delta <= 0) return { revoked: 0 };
  try {
    const revoke: LedgerEntryInput = {
      user: purchase.user,
      bucket: purchase.bucket,
      delta: -purchase.delta,
      reason: "revoke",
      transactionId,
      productId: purchase.productId,
      idempotencyKey: `revoke:${transactionId}`,
      note: "Refunded by the store",
    };
    await CreditLedger.create(revoke);
    return { revoked: purchase.delta };
  } catch (error) {
    if (isDuplicateKey(error)) return { revoked: 0 };
    throw error;
  }
}

/* Trip pools ------------------------------------------------------------------------------------- */

export interface PoolTransfer {
  userId: IdLike;
  tripId: IdLike;
  /** Whole credits, > 0 (checked by the caller). */
  amount: number;
  /** Makes a retried request move the credits once. */
  requestId: string;
}

/**
 * The idempotency-key prefix for one pool transfer. `requestId` comes from the client, so it is
 * scoped to the trip and the member moving credits: the same id used on another trip (or by
 * another member) is a different transfer, not a replay to skip.
 */
const poolKeyOf = ({ userId, tripId, requestId }: Omit<PoolTransfer, "amount">): string =>
  `pool:${tripId}:${userId}:${requestId}`;

/**
 * Moves purchased credits (subscription first, then packs) from the owner into a trip's pool.
 * Free monthly credits can't be pooled: they'd outlive their month inside the pool.
 * Throws CreditRequestError (402) when the owner hasn't enough. Returns the pool's new balance.
 */
export async function allocateToPool({ userId, tripId, amount, requestId }: PoolTransfer): Promise<number> {
  const poolKey = poolKeyOf({ userId, tripId, requestId });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await lock(userId, session);
      await lock(tripId, session);
      if (await CreditLedger.exists({ idempotencyKey: `${poolKey}:in` }).session(session)) return;

      const { sub, paid } = await bucketBalances(userId, session);
      const fromSub = Math.min(Math.max(0, sub), amount);
      const fromPaid = Math.min(Math.max(0, paid), amount - fromSub);
      if (fromSub + fromPaid < amount) {
        throw new CreditRequestError(
          `You have ${Math.max(0, sub) + Math.max(0, paid)} purchased credits to share. Free monthly credits can't go into a pool.`,
          402,
        );
      }

      const entries: LedgerEntryInput[] = [];
      if (fromSub > 0) entries.push({ user: userId, trip: tripId, bucket: "sub", delta: -fromSub, reason: "pool_allocate", idempotencyKey: `${poolKey}:sub` });
      if (fromPaid > 0) entries.push({ user: userId, trip: tripId, bucket: "paid", delta: -fromPaid, reason: "pool_allocate", idempotencyKey: `${poolKey}:paid` });
      entries.push({ user: userId, trip: tripId, bucket: "pool", delta: amount, reason: "pool_allocate", idempotencyKey: `${poolKey}:in` });
      await CreditLedger.insertMany(entries, { session, ordered: true });
    });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  } finally {
    await session.endSession();
  }
  return poolBalance(tripId);
}

/**
 * Moves unspent pool credits back to the owner, as pack credits (they never expire). Throws
 * CreditRequestError (400) when the pool has less than `amount`. Returns the pool's new balance.
 */
export async function withdrawFromPool({ userId, tripId, amount, requestId }: PoolTransfer): Promise<number> {
  const poolKey = poolKeyOf({ userId, tripId, requestId });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await lock(tripId, session);
      if (await CreditLedger.exists({ idempotencyKey: `${poolKey}:out` }).session(session)) return;
      const balance = await poolBalance(tripId, session);
      if (balance < amount) throw new CreditRequestError(`The pool has ${balance} credits.`, 400);
      const entries: LedgerEntryInput[] = [
        { user: userId, trip: tripId, bucket: "pool", delta: -amount, reason: "pool_withdraw", idempotencyKey: `${poolKey}:out` },
        { user: userId, trip: tripId, bucket: "paid", delta: amount, reason: "pool_withdraw", idempotencyKey: `${poolKey}:back` },
      ];
      await CreditLedger.insertMany(entries, { session, ordered: true });
    });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  } finally {
    await session.endSession();
  }
  return poolBalance(tripId);
}

/** A pool movement with the member who made it. */
export interface PoolEntryUser {
  _id: Types.ObjectId;
  name?: string | null;
  imageUrl?: string | null;
}

/**
 * The pool's balance and its latest 30 movements (newest first), for the trip settings card.
 * `entries[].user` is populated with name and image, or null for a user that no longer exists.
 */
export async function poolSummary(tripId: IdLike) {
  const [balance, entries] = await Promise.all([
    poolBalance(tripId),
    CreditLedger.find({ trip: tripId, bucket: "pool" })
      .sort({ createdAt: -1 })
      .limit(30)
      .select("user delta reason job createdAt")
      .populate<{ user: PoolEntryUser | null }>("user", "name imageUrl")
      .lean(),
  ]);
  return { balance, entries };
}
