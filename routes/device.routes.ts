// routes/device.routes.ts — mounted at /api/devices.

import { deviceRoutes } from "../contract/devices.ts";
import { registerDevice, unregisterDevice } from "../controllers/device.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";

const router = contractRouter("/devices");

register(router, deviceRoutes.register, protect, registerDevice);
register(router, deviceRoutes.unregister, protect, unregisterDevice);

export default router.router;
