// routes/sync.routes.ts — mounted at /api/sync (index.ts).

import { syncRoutes } from "../contract/sync.ts";
import { getTripRevisions } from "../controllers/sync.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";
import { requireTripMember } from "../middleware/membership.ts";

const router = contractRouter("/sync");

// Its own rate-limit bucket (index.ts): this runs on every reconnect and every foreground, which
// is exactly the burst the general limiter is there to stop.
register(router, syncRoutes.revisions, protect, requireTripMember(), getTripRevisions);

export default router.router;
