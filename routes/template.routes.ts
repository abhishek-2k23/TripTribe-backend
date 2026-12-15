// routes/template.routes.ts

import { templateRoutes } from "../contract/templates.ts";
import { cloneTemplate, getTemplate, listTemplates } from "../controllers/template.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";

const router = contractRouter("/templates"); // mounted at /api/templates in index.ts

register(router, templateRoutes.list, protect, listTemplates);
register(router, templateRoutes.get, protect, getTemplate);
register(router, templateRoutes.clone, protect, cloneTemplate);

export default router.router;
