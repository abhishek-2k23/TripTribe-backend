// routes/home.routes.ts

import { homeRoutes } from "../contract/home.ts";
import { getHome, getWallet } from "../controllers/home.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";

// Mounted at /api, so these are GET /api/home and GET /api/wallet.
const router = contractRouter("");

register(router, homeRoutes.home, protect, getHome);
register(router, homeRoutes.wallet, protect, getWallet);

export default router.router;
