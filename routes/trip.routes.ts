// routes/trip.routes.ts — mounted at /api/trips (index.ts).

import { tripRoutes } from "../contract/trips.ts";
import { getCreditPool, moveCreditPool } from "../controllers/creditPool.controller.ts";
import {
  createTrip,
  getMyTrips,
  getSingleTrip,
  joinTrip,
  updateMemberRole,
  updateTrip,
  updateTripBudget,
} from "../controllers/trip.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";
import { requireTripMember } from "../middleware/membership.ts";

const router = contractRouter("/trips");

register(router, tripRoutes.create, protect, createTrip);
register(router, tripRoutes.join, protect, joinTrip);

// requireTripMember replaces the old authorizeTripRole: same roles, but it also rejects a malformed
// trip id with a 400 instead of throwing, and it is the single membership check used everywhere.
register(router, tripRoutes.update, protect, requireTripMember(["owner", "editor"]), updateTrip);
register(router, tripRoutes.setRole, protect, requireTripMember(["owner"]), updateMemberRole);
register(router, tripRoutes.setBudget, protect, requireTripMember(["owner", "editor"]), updateTripBudget);

// Trip credit pools (ai-plan §8.3): any member can see it, only the owner moves credits.
register(router, tripRoutes.creditPool, protect, requireTripMember(), getCreditPool);
register(router, tripRoutes.moveCreditPool, protect, requireTripMember(["owner"]), moveCreditPool);

// Before /:tripId, which would otherwise match "my-trips".
register(router, tripRoutes.myTrips, protect, getMyTrips);
register(router, tripRoutes.get, protect, requireTripMember(), getSingleTrip);

export default router.router;
