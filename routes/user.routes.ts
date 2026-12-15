// routes/user.routes.ts

import { userRoutes } from "../contract/users.ts";
import { deleteMyAccount, exportMyData } from "../controllers/account.controller.ts";
import { getMe, syncUser, updateProfile } from "../controllers/user.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";

const router = contractRouter("/users");

// Returns the signed-in user; clients call it right after sign-in.
register(router, userRoutes.sync, protect, syncUser);
register(router, userRoutes.me, protect, getMe);
register(router, userRoutes.update, protect, updateProfile);

// Account deletion and data export (store compliance)
register(router, userRoutes.deleteMe, protect, deleteMyAccount);
register(router, userRoutes.exportMe, protect, exportMyData);

export default router.router;
