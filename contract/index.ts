// contract/index.ts — the whole API: every route group, and every schema and type.
//
// Clients import from here (their synced copy is src/contract/index.ts). `apiRoutes` is the route
// table; each entry carries its method, path and request/response schemas.

import { aiRoutes } from "./ai.ts";
import { authRoutes } from "./auth.ts";
import { checklistRoutes } from "./checklist.ts";
import { creditRoutes } from "./credits.ts";
import { deviceRoutes } from "./devices.ts";
import { discussionRoutes } from "./discussion.ts";
import { expenseRoutes } from "./expenses.ts";
import { fileRoutes } from "./files.ts";
import { healthRoutes } from "./health.ts";
import { homeRoutes } from "./home.ts";
import { itineraryRoutes } from "./itinerary.ts";
import { placeRoutes } from "./places.ts";
import { syncRoutes } from "./sync.ts";
import { templateRoutes } from "./templates.ts";
import { tripRoutes } from "./trips.ts";
import { userRoutes } from "./users.ts";
import { weatherRoutes } from "./weather.ts";

export const apiRoutes = {
  ai: aiRoutes,
  auth: authRoutes,
  checklist: checklistRoutes,
  credits: creditRoutes,
  devices: deviceRoutes,
  discussion: discussionRoutes,
  expenses: expenseRoutes,
  files: fileRoutes,
  health: healthRoutes,
  home: homeRoutes,
  itinerary: itineraryRoutes,
  places: placeRoutes,
  sync: syncRoutes,
  templates: templateRoutes,
  trips: tripRoutes,
  users: userRoutes,
  weather: weatherRoutes,
};

export * from "./ai.ts";
export * from "./auth.ts";
export * from "./checklist.ts";
export * from "./credits.ts";
export * from "./devices.ts";
export * from "./discussion.ts";
export * from "./expenses.ts";
export * from "./files.ts";
export * from "./health.ts";
export * from "./home.ts";
export * from "./http.ts";
export * from "./itinerary.ts";
export * from "./places.ts";
export * from "./sync.ts";
export * from "./templates.ts";
export * from "./trips.ts";
export * from "./users.ts";
export * from "./weather.ts";
