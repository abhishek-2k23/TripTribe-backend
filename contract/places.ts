// contract/places.ts — structured places on trips and activities, and the Google Places proxy.

import { z } from "zod";

import { Binary, ok, route } from "./http.ts";

export const TripTheme = z.enum(["monsoon", "mountain", "coast", "desert", "heritage", "wild", "city"]);
export type TripTheme = z.infer<typeof TripTheme>;

export const LatLng = z.object({ lat: z.number(), lng: z.number() });
export type LatLng = z.infer<typeof LatLng>;

/** A trip's resolved destination. Set by the server; the trip's `location` is still what people see. */
export const TripPlace = z.object({
  placeId: z.string().nullish(),
  name: z.string().nullish(),
  address: z.string().nullish(),
  lat: z.number().nullish(),
  lng: z.number().nullish(),
  country: z.string().nullish(),
  /** State or province. */
  admin1: z.string().nullish(),
  types: z.array(z.string()).nullish(),
});
export type TripPlace = z.infer<typeof TripPlace>;

/** A structured place on an activity: picked from search, an AI plan or a template. */
export const ActivityPlace = z.object({
  placeId: z.string().nullish(),
  name: z.string().nullish(),
  address: z.string().nullish(),
  lat: z.number().nullish(),
  lng: z.number().nullish(),
  types: z.array(z.string()).nullish(),
  /** Places photo resource name, served by `GET /places/photo/{photoRef}`. */
  photoRef: z.string().nullish(),
});
export type ActivityPlace = z.infer<typeof ActivityPlace>;

/* ------------------------------------------------------------------ *
 * Google Places proxy (`/places/*`). The Maps key never leaves the server; every call spends the
 * user's daily quota for its kind, unless the server answers from its cache. With no key
 * configured these answer 503 `{ code: "PLACES_NOT_CONFIGURED" }`; a spent quota is 429
 * `{ code: "QUOTA_EXCEEDED", retryAfterSeconds }`.
 * ------------------------------------------------------------------ */

/** A Google place id. */
export const PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{10,300}$/;
/** A photo resource name as Places returns it: `places/{placeId}/photos/{photoId}`. */
export const PHOTO_REF_PATTERN = /^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/;

/** `"12.34,56.78"` → `{ lat, lng }` rounded to ~11 m, or null when malformed or out of range. */
export function parseLatLng(value: string): LatLng | null {
  const [lat, lng] = value.split(",").map(Number);
  if (lat === undefined || lng === undefined || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat: Math.round(lat * 1e4) / 1e4, lng: Math.round(lng * 1e4) / 1e4 };
}

/** `lat,lng` in a query string. */
const LatLngParam = (message: string) =>
  z.string().transform((value, ctx) => {
    const point = parseLatLng(value);
    if (!point) {
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    }
    return point;
  });

/** Google requires these to be shown wherever the photo is (Places API policies). */
export const PhotoAttribution = z.object({ name: z.string(), uri: z.string().nullable() });
export type PhotoAttribution = z.infer<typeof PhotoAttribution>;

export const PlacePhoto = z.object({
  /** Serve it with `GET /places/photo/{ref}`. */
  ref: z.string(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  attributions: z.array(PhotoAttribution),
});
export type PlacePhoto = z.infer<typeof PlacePhoto>;

/** `q` is trimmed, 2–120 characters; `near` (`lat,lng`) biases results toward it. */
export const PlaceSearchQuery = z.object({
  q: z
    .string()
    .default("")
    .transform((value) => value.trim().replace(/\s+/g, " "))
    .pipe(z.string().min(2, "Type at least two characters").max(120, "That search is too long")),
  /** An empty value counts as not sent. */
  near: z
    .string()
    .optional()
    .transform((value) => value || undefined)
    .pipe(LatLngParam("near must be lat,lng").optional()),
});
export type PlaceSearchQuery = z.input<typeof PlaceSearchQuery>;

/** One place-picker result. */
export const PlaceResult = z.object({
  placeId: z.string(),
  name: z.string().nullish(),
  address: z.string().nullish(),
  lat: z.number().nullish(),
  lng: z.number().nullish(),
  /** At most five. */
  types: z.array(z.string()),
  /** The first photo, if the place has one. */
  photoRef: z.string().nullable(),
});
export type PlaceResult = z.infer<typeof PlaceResult>;

export const PlaceDetails = PlaceResult.extend({
  country: z.string().nullable(),
  /** State or province. */
  admin1: z.string().nullable(),
  /** Up to three, each with the attributions that must be shown beside it. */
  photos: z.array(PlacePhoto),
});
export type PlaceDetails = z.infer<typeof PlaceDetails>;

export const PlaceDetailsParams = z.object({
  placeId: z.string().regex(PLACE_ID_PATTERN, "Invalid place id"),
});

export const PlacePhotoParams = z.object({
  photoRef: z.string().regex(PHOTO_REF_PATTERN, "Invalid photo reference"),
});

/** `w` is snapped up to 200, 400, 800 or 1200 (default 800). */
export const PlacePhotoQuery = z.object({
  w: z.coerce.number().optional().catch(undefined),
});
export type PlacePhotoQuery = z.input<typeof PlacePhotoQuery>;

export const STATIC_MAP_MAX_STOPS = 12;

/**
 * `stops` is `lat,lng|lat,lng|…` in visiting order (1–12); `w` and `h` are clamped to 80–640
 * (defaults 640×240); `theme=dark` for the night basemap.
 */
export const StaticMapQuery = z.object({
  stops: z
    .string()
    .default("")
    .transform((value, ctx) => {
      const raw = value.split("|").filter(Boolean);
      const fail = (message: string) => {
        ctx.addIssue({ code: "custom", message });
        return z.NEVER;
      };
      if (!raw.length) return fail("stops is required: lat,lng|lat,lng");
      if (raw.length > STATIC_MAP_MAX_STOPS) return fail(`At most ${STATIC_MAP_MAX_STOPS} stops`);
      const stops: LatLng[] = [];
      for (const part of raw) {
        const point = parseLatLng(part);
        if (!point) return fail("Each stop must be lat,lng");
        stops.push(point);
      }
      return stops;
    }),
  w: z.coerce.number().optional().catch(undefined),
  h: z.coerce.number().optional().catch(undefined),
  /** Anything but `dark` is the light basemap. */
  theme: z.enum(["light", "dark"]).optional().catch(undefined),
});
export type StaticMapQuery = z.input<typeof StaticMapQuery>;

export const placeRoutes = {
  /** Debounce: every uncached query spends the search quota. Cached for 10 minutes. */
  search: route({
    method: "GET",
    path: "/places/search",
    query: PlaceSearchQuery,
    response: z.object({ success: z.literal(true), count: z.number().int(), data: z.array(PlaceResult) }),
  }),
  /** A PNG of the stops, numbered, joined by a line. Load it by URL with the auth header. */
  staticMap: route({ method: "GET", path: "/places/static-map", query: StaticMapQuery, response: Binary }),
  /**
   * A 302 to the photo on Google's CDN. Load it by URL with the auth header. `photoRef` is itself a
   * path (`places/…/photos/…`) and goes into the URL unescaped.
   */
  photo: route({
    method: "GET",
    path: "/places/photo/:photoRef(*)",
    params: PlacePhotoParams,
    query: PlacePhotoQuery,
    response: Binary,
  }),
  /** 404 "Place not found" when Google doesn't know the id. */
  details: route({ method: "GET", path: "/places/:placeId", params: PlaceDetailsParams, response: ok(PlaceDetails) }),
};
