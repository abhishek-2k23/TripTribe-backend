// controllers/purchases.controller.ts
//
// The RevenueCat webhook (design.md D-041): store purchases become ledger grants.
//
// RevenueCat signs nothing. It sends back the Authorization header value configured for the
// webhook in its dashboard, so that value is a shared secret (REVENUECAT_WEBHOOK_AUTH) compared
// in constant time. Grants are keyed on the store transaction id (lib/credits.ts), so RevenueCat's
// retries, and the same purchase arriving as two event types, grant once.
//
// Responses: 200 for everything handled or deliberately ignored — anything else makes RevenueCat
// retry, which is right only for our own failures (500) and a misconfigured secret (401/503).

import crypto from "node:crypto";
import type { RequestHandler } from "express";
import mongoose from "mongoose";

import { productFor } from "../config/products.ts";
import { creditRoutes, type PurchaseWebhookResult, type RevenueCatEvent } from "../contract/credits.ts";
import { grantPurchase, revokePurchase } from "../lib/credits.ts";
import { HttpError, handle } from "../lib/http.ts";
import User from "../models/user.model.ts";

const GRANT_EVENTS = new Set(["NON_RENEWING_PURCHASE", "INITIAL_PURCHASE", "RENEWAL"]);

function authorized(header: string | undefined, expected: string): boolean {
  if (typeof header !== "string") return false;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Runs before the body is validated, so an unauthenticated caller learns nothing about the body
 * format: 503 when no secret is configured, 401 when the header doesn't match it.
 */
export const requireRevenueCat: RequestHandler = (req, res, next) => {
  const expected = process.env.REVENUECAT_WEBHOOK_AUTH;
  // Answered here rather than thrown, so it carries no development stack trace: it's a setup
  // state RevenueCat retries through, not a server fault.
  if (!expected) {
    res.status(503).json({ success: false, message: "Purchases aren't configured" });
    return;
  }
  if (!authorized(req.get("authorization"), expected)) return next(new HttpError(401, "Unauthorized"));
  next();
};

/**
 * The Mongo user a purchase belongs to. The app logs RevenueCat in with the Mongo id, so it's the
 * app user id — or, for a purchase made before sign-in finished, one of its aliases.
 */
async function resolveUser(event: RevenueCatEvent): Promise<string | null> {
  const candidates = [event.app_user_id, event.original_app_user_id, ...(event.aliases ?? [])].filter(
    (id): id is string => typeof id === "string" && mongoose.isValidObjectId(id),
  );
  for (const id of candidates) {
    if (await User.exists({ _id: id })) return id;
  }
  return null;
}

// POST /api/credits/grant — behind requireRevenueCat.
export const revenueCatWebhook = handle(creditRoutes.grant, async ({ body }): Promise<PurchaseWebhookResult> => {
  const { event } = body;

  if (event.type === "TEST") return { success: true, handled: "test" };

  if (GRANT_EVENTS.has(event.type)) {
    const productId = event.product_id;
    if (!productId || !productFor(productId)) {
      console.warn(`[purchases] ignoring unknown product ${productId} (event ${event.id})`);
      return { success: true, handled: "unknown_product" };
    }
    const userId = await resolveUser(event);
    if (!userId) {
      // Retrying won't make the user appear. Loud, so support can grant by hand.
      console.error(`[purchases] no user for event ${event.id} (app user ${event.app_user_id})`);
      return { success: true, handled: "unknown_user" };
    }
    // Without either id the grant couldn't be keyed, and every such event would share one key.
    const transactionId = event.transaction_id ?? event.id;
    if (!transactionId) throw new HttpError(400, "Event has no transaction id");

    const result = await grantPurchase({ userId, productId, transactionId, environment: event.environment });
    return { success: true, handled: result.duplicate ? "duplicate" : "granted", credits: result.granted };
  }

  // A store refund arrives as a cancellation with this reason; an ordinary subscription
  // cancellation only stops future renewals and takes nothing back.
  if (event.type === "CANCELLATION" && event.cancel_reason === "CUSTOMER_SUPPORT" && event.transaction_id) {
    const result = await revokePurchase(event.transaction_id);
    return { success: true, handled: "revoked", credits: result.revoked };
  }

  return { success: true, handled: "ignored" };
});
