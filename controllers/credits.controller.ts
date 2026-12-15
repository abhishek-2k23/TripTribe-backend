// controllers/credits.controller.ts

import { creditRoutes } from "../contract/credits.ts";
import { getBalance } from "../lib/credits.ts";
import { handle, success, wire } from "../lib/http.ts";
import { currentUser } from "../middleware/auth.ts";
import CreditLedger from "../models/creditLedger.model.ts";

// GET /api/credits/balance — also writes this month's free grant if it hasn't been written yet.
export const getCreditBalance = handle(creditRoutes.balance, async (input, req) =>
  success(wire(await getBalance(currentUser(req)._id))),
);

// GET /api/credits/ledger — newest first.
export const getCreditLedger = handle(creditRoutes.ledger, async (input, req) => {
  // Pool rows name this user as funder or spender but belong to the trip; the pool shows them.
  const entries = await CreditLedger.find({ user: currentUser(req)._id, bucket: { $ne: "pool" } })
    .sort({ createdAt: -1 })
    .limit(100)
    .select("bucket delta reason job trip productId note createdAt")
    .lean();
  return { success: true as const, count: entries.length, data: wire(entries) };
});
