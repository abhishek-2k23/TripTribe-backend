// routes/auth.routes.ts
//
// Public: these are how a session token is obtained. Rate limited per IP (index.ts).

import { authRoutes } from "../contract/auth.ts";
import { login, register as registerUser } from "../controllers/auth.controller.ts";
import { contractRouter, register } from "../lib/http.ts";

const router = contractRouter("/auth");

register(router, authRoutes.register, registerUser);
register(router, authRoutes.login, login);

export default router.router;
