// controllers/creditPool.controller.ts
//
// Trip credit pools (ai-plan §8.3): the owner puts purchased credits into a trip, and every owner
// and editor's AI work on that trip spends from it first. Membership is checked by
// requireTripMember; moving credits is owner-only (routes/trip.routes.ts).

import { tripRoutes } from "../contract/trips.ts";
import { CreditRequestError, allocateToPool, poolSummary, withdrawFromPool } from "../lib/credits.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { bumpRevisionFor } from "../lib/revisions.ts";
import { currentUser } from "../middleware/auth.ts";
import { currentTrip } from "../middleware/membership.ts";

// GET /api/trips/:tripId/credit-pool
export const getCreditPool = handle(tripRoutes.creditPool, async (input, req) => {
  const { trip, role } = currentTrip(req);
  const { balance, entries } = await poolSummary(trip._id);
  return success({
    balance,
    entries: wire(entries),
    canSpend: role === "owner" || role === "editor",
    canManage: role === "owner",
  });
});

// POST /api/trips/:tripId/credit-pool   { action: "allocate" | "withdraw", amount, requestId }
export const moveCreditPool = handle(tripRoutes.moveCreditPool, async ({ body }, req) => {
  const { trip } = currentTrip(req);
  const { action, amount, requestId } = body;

  const args = { userId: currentUser(req)._id, tripId: trip._id, amount, requestId };
  let balance: number;
  try {
    balance = action === "allocate" ? await allocateToPool(args) : await withdrawFromPool(args);
  } catch (error) {
    if (error instanceof CreditRequestError) throw new HttpError(error.statusCode, error.message);
    throw error;
  }
  await bumpRevisionFor(req, trip._id, "budget");

  return success({ balance });
});
