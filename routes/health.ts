// routes/health.ts — mounted at /api/health. Public.

import { healthRoutes } from "../contract/health.ts";
import { detailedHealthCheck, healthCheck } from "../controllers/healthController.ts";
import { contractRouter, register } from "../lib/http.ts";

const router = contractRouter("/health");

register(router, healthRoutes.check, healthCheck);
register(router, healthRoutes.detailed, detailedHealthCheck);

export default router.router;
