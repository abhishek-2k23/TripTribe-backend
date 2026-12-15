// routes/weather.routes.ts — mounted at /api/weather.

import { weatherRoutes } from "../contract/weather.ts";
import { getWeather } from "../controllers/weather.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";
import { withQuota } from "../middleware/quota.ts";

const router = contractRouter("/weather");

// Membership is checked in the handler when the request names a trip; plain coordinates need none.
register(router, weatherRoutes.get, protect, withQuota("weather"), getWeather);

export default router.router;
