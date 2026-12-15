// routes/message.router.ts — mounted at /api/discussion.

import { discussionRoutes } from "../contract/discussion.ts";
import { getTripMessages, sendMessage } from "../controllers/message.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";
import { requireTripMember } from "../middleware/membership.ts";

const router = contractRouter("/discussion");

// Reading and posting to a trip's discussion both require membership of that trip (design.md D-012).
register(router, discussionRoutes.list, protect, requireTripMember(), getTripMessages);
register(router, discussionRoutes.send, protect, requireTripMember(), sendMessage);

export default router.router;
