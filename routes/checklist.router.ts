// routes/checklist.router.ts

import { checklistRoutes } from "../contract/checklist.ts";
import { bulkAddChecklistItems, getTripChecklist, toggleItem } from "../controllers/checklist.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";
import { requireTripMember } from "../middleware/membership.ts";

const router = contractRouter("/checklist"); // mounted at /api/checklist in index.ts

// Every route is membership-gated (design.md D-012).
register(router, checklistRoutes.addItems, protect, requireTripMember(["owner", "editor"]), bulkAddChecklistItems);
register(router, checklistRoutes.forTrip, protect, requireTripMember(), getTripChecklist);
register(router, checklistRoutes.toggleItem, protect, requireTripMember(), toggleItem);

export default router.router;
