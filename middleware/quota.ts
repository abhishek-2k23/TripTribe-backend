// middleware/quota.ts
//
// Puts a user's daily quota in front of a proxied third-party call (design.md D-002).
//
// The middleware refuses a request outright once the allowance is gone, and the handler calls
// `spendRequestQuota(req)` right before it actually goes upstream — so a cache hit costs nothing.

import type { Request, RequestHandler, Response } from "express";

import { HttpError } from "../lib/http.ts";
import { type QuotaBucket, QuotaExceededError, remainingQuota, secondsUntilReset, spendQuota } from "../lib/quota.ts";
import { currentUser } from "./auth.ts";

/** The bucket `withQuota` put in front of each request it let through. */
const buckets = new WeakMap<Request, QuotaBucket>();

/**
 * The 429 for a spent quota: `{ success: false, code: "QUOTA_EXCEEDED", message, retryAfterSeconds }`
 * plus a `Retry-After` header.
 */
export function quotaExceeded(res: Response, error: QuotaExceededError): HttpError {
  const retryAfterSeconds = secondsUntilReset();
  res.set("Retry-After", String(retryAfterSeconds));
  return new HttpError(429, error.message, { code: error.code, retryAfterSeconds });
}

/** A QuotaExceededError as its 429; any other error unchanged. For a handler's catch block. */
export const withQuotaStatus = (res: Response, error: unknown): unknown =>
  error instanceof QuotaExceededError ? quotaExceeded(res, error) : error;

/** Behind `protect`. Refuses the request once the user's allowance for `bucket` is gone. */
export const withQuota =
  (bucket: QuotaBucket): RequestHandler =>
  async (req, res, next) => {
    try {
      if ((await remainingQuota(currentUser(req)._id, bucket)) <= 0) {
        throw quotaExceeded(res, new QuotaExceededError(bucket));
      }
      buckets.set(req, bucket);
      next();
    } catch (error) {
      next(error);
    }
  };

/**
 * Spends from the quota `withQuota` checked, right before the upstream call it pays for. Throws
 * QuotaExceededError when a concurrent request took the last unit.
 */
export function spendRequestQuota(req: Request, amount = 1): Promise<void> {
  const bucket = buckets.get(req);
  if (!bucket) throw new Error(`${req.method} ${req.path} spends quota but isn't behind withQuota`);
  return spendQuota(currentUser(req)._id, bucket, amount);
}
