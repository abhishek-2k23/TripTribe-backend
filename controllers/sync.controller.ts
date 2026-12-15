// controllers/sync.controller.ts
//
// The reconnect / foreground catch-up read (design.md D-010). Membership is checked by
// requireTripMember; the counters themselves come from lib/revisions.ts.

import { syncRoutes } from "../contract/sync.ts";
import { handle, success } from "../lib/http.ts";
import { readRevisions } from "../lib/revisions.ts";
import { currentTrip } from "../middleware/membership.ts";

// GET /api/sync/:tripId/rev
export const getTripRevisions = handle(syncRoutes.revisions, async (input, req, res) => {
  const tripId = String(currentTrip(req).trip._id);
  res.set("Cache-Control", "no-store");
  return success({ tripId, sections: await readRevisions(tripId) });
});
