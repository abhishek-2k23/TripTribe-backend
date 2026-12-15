// routes/credits.routes.ts

import { creditRoutes } from "../contract/credits.ts";
import { getCreditBalance, getCreditLedger } from "../controllers/credits.controller.ts";
import { requireRevenueCat, revenueCatWebhook } from "../controllers/purchases.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";

const router = contractRouter("/credits");

register(router, creditRoutes.balance, protect, getCreditBalance);
register(router, creditRoutes.ledger, protect, getCreditLedger);
// RevenueCat, not a user: authenticated by its shared Authorization header, not a user session.
register(router, creditRoutes.grant, requireRevenueCat, revenueCatWebhook);

export default router.router;
