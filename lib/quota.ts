// lib/quota.ts
//
// Spending a user's daily quota (config/quotas.ts). Call `spendQuota` immediately before the
// outbound request it pays for, never after: a quota checked after the call has already been billed.

import type { Types } from "mongoose";

import { type QuotaBucket, quotas } from "../config/quotas.ts";
import UsageCounter from "../models/usageCounter.model.ts";

export type { QuotaBucket };

const DAY_MS = 24 * 60 * 60 * 1000;

export class QuotaExceededError extends Error {
  readonly code = "QUOTA_EXCEEDED";
  readonly statusCode = 429;
  readonly bucket: QuotaBucket;
  readonly limit: number | undefined;

  constructor(bucket: QuotaBucket, limit?: number) {
    super("You've hit today's limit for this. It resets at midnight UTC.");
    this.name = "QuotaExceededError";
    this.bucket = bucket;
    this.limit = limit;
  }
}

const today = (): string => new Date().toISOString().slice(0, 10);

/** Seconds until the counters roll over, for `Retry-After`. */
export const secondsUntilReset = (): number => {
  const now = Date.now();
  return Math.max(1, Math.ceil((Math.floor(now / DAY_MS) * DAY_MS + DAY_MS - now) / 1000));
};

const isDuplicateKey = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === 11000;

/**
 * Takes `amount` from the user's allowance for `bucket`, or throws QuotaExceededError.
 *
 * The filter only matches while the count is under the limit, so the check and the increment are one
 * operation: two requests racing for the last unit can't both get it. At the limit the filter
 * matches nothing, the upsert tries to insert a second row with the same unique key, and the
 * duplicate-key error is the refusal.
 */
export async function spendQuota(userId: Types.ObjectId | string, bucket: QuotaBucket, amount = 1): Promise<void> {
  if (quotas.disabled) return;
  const limit = quotas[bucket];
  // Untyped callers can still pass any string.
  if (!limit) throw new Error(`Unknown quota bucket "${bucket}"`);

  const day = today();
  try {
    await UsageCounter.findOneAndUpdate(
      { key: `${String(userId)}:${bucket}:${day}`, count: { $lte: limit - amount } },
      {
        $inc: { count: amount },
        $setOnInsert: {
          user: userId,
          bucket,
          day,
          expiresAt: new Date(Date.parse(`${day}T00:00:00Z`) + 2 * DAY_MS),
        },
      },
      { upsert: true }
    );
  } catch (error) {
    if (isDuplicateKey(error)) throw new QuotaExceededError(bucket, limit);
    throw error;
  }
}

/** What's left today, for a pre-check that saves work on a request that would be refused anyway. */
export async function remainingQuota(userId: Types.ObjectId | string, bucket: QuotaBucket): Promise<number> {
  if (quotas.disabled) return Infinity;
  const row = await UsageCounter.findOne({ key: `${String(userId)}:${bucket}:${today()}` }).select("count").lean();
  return Math.max(0, quotas[bucket] - (row?.count ?? 0));
}
