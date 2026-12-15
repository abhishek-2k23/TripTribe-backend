// routes/places.routes.ts — mounted at /api/places.

import { placeRoutes } from "../contract/places.ts";
import { getPlaceDetails, getPlacePhoto, getStaticMap, searchPlaces } from "../controllers/places.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";
import { withQuota } from "../middleware/quota.ts";

const router = contractRouter("/places");

// Fixed paths first: `/:placeId` would otherwise swallow them.
register(router, placeRoutes.search, protect, withQuota("placesSearch"), searchPlaces);
register(router, placeRoutes.staticMap, protect, withQuota("staticMap"), getStaticMap);
// A photo reference is itself a path (`places/{placeId}/photos/{photoId}`), hence the wildcard param.
register(router, placeRoutes.photo, protect, withQuota("placesPhoto"), getPlacePhoto);
register(router, placeRoutes.details, protect, withQuota("placesDetails"), getPlaceDetails);

export default router.router;
