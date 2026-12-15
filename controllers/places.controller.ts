// controllers/places.controller.ts
//
// Proxies for Google Maps Platform (ai-plan §4, design.md D-003). The Maps key never leaves the
// server; each route sits behind the user's daily quota (middleware/quota.ts) and spends it only
// when it's about to go upstream, so cached answers are free.

import type { Response } from "express";

import { type PlaceResult, placeRoutes } from "../contract/places.ts";
import { HttpError, handle, handleRaw, success } from "../lib/http.ts";
import {
  PlacesError,
  type StaticMapImage,
  type StoredPlace,
  fetchStaticMap,
  getPhotoUri,
  getPlace,
  searchPlacesForPicker,
} from "../lib/places.ts";
import { createTtlCache } from "../lib/ttlCache.ts";
import { spendRequestQuota, withQuotaStatus } from "../middleware/quota.ts";

// Someone refining "fort" → "fort aguada" → back to "fort" shouldn't pay twice.
const searchCache = createTtlCache<PlaceResult[]>({ ttlMs: 10 * 60 * 1000, maxEntries: 1000 });
// Google's photo URIs are short-lived; well under an hour is safe to hand out again.
const photoCache = createTtlCache<string>({ ttlMs: 45 * 60 * 1000, maxEntries: 2000 });
// One image per unique stop-set and size. Bounded by bytes so a burst of trips can't eat the heap.
const mapCache = createTtlCache<StaticMapImage>({
  ttlMs: 24 * 60 * 60 * 1000,
  maxEntries: 2000,
  maxBytes: 48 * 1024 * 1024,
  sizeOf: (value) => value.body.length,
});

const PHOTO_WIDTHS = [200, 400, 800, 1200] as const;

/** Upstream and quota errors as the responses clients expect; anything else goes on unchanged. */
function placesFailure(res: Response, error: unknown): unknown {
  if (!(error instanceof PlacesError)) return withQuotaStatus(res, error);
  if (error.code === "PLACES_NOT_CONFIGURED") {
    return new HttpError(503, "Maps aren't available right now.", { code: error.code });
  }
  if (error.statusCode === 404) return new HttpError(404, "Place not found");
  if (error.statusCode === 502) {
    console.warn("[places] upstream failure:", error.message);
    return new HttpError(502, "Maps couldn't be reached. Try again in a moment.");
  }
  return error;
}

const firstPhoto = (place: StoredPlace) => place.photos?.[0] ?? null;

/** What a client needs to pick a place and show it. */
function toResult(place: StoredPlace): PlaceResult {
  const photo = firstPhoto(place);
  return {
    placeId: place.placeId,
    name: place.name,
    address: place.address,
    lat: place.lat,
    lng: place.lng,
    types: (place.types ?? []).slice(0, 5),
    photoRef: photo?.ref ?? null,
  };
}

// GET /api/places/search?q=&near=lat,lng
export const searchPlaces = handle(placeRoutes.search, async ({ query }, req, res) => {
  try {
    const { q, near } = query;
    const key = `${q.toLowerCase()}|${near ? `${near.lat.toFixed(2)},${near.lng.toFixed(2)}` : ""}`;
    let results = searchCache.get(key);
    if (!results) {
      await spendRequestQuota(req);
      results = (await searchPlacesForPicker({ query: q, near })).map(toResult);
      searchCache.set(key, results);
    }

    res.set("Cache-Control", "private, max-age=600");
    return { success: true as const, count: results.length, data: results };
  } catch (error) {
    throw placesFailure(res, error);
  }
});

// GET /api/places/:placeId
export const getPlaceDetails = handle(placeRoutes.details, async ({ params }, req, res) => {
  try {
    const { place } = await getPlace(params.placeId, { spend: () => spendRequestQuota(req) });
    res.set("Cache-Control", "private, max-age=3600");
    return success({
      ...toResult(place),
      country: place.country ?? null,
      admin1: place.admin1 ?? null,
      // Google requires these to be shown wherever the photo is (Places API policies).
      photos: place.photos ?? [],
    });
  } catch (error) {
    throw placesFailure(res, error);
  }
});

// GET /api/places/photo/places/{placeId}/photos/{photoId}?w=400
export const getPlacePhoto = handleRaw(placeRoutes.photo, async ({ params, query }, req, res) => {
  try {
    const { photoRef } = params;

    // Snap to a few widths, so the cache isn't split by every screen size.
    const requested = query.w || 800;
    const width = PHOTO_WIDTHS.find((w) => w >= requested) ?? PHOTO_WIDTHS[PHOTO_WIDTHS.length - 1];

    const key = `${photoRef}|${width}`;
    let uri = photoCache.get(key);
    if (!uri) {
      await spendRequestQuota(req);
      uri = await getPhotoUri(photoRef, { maxWidthPx: width });
      photoCache.set(key, uri);
    }

    // The bytes come from Google's CDN, not through this server, and that URL carries no key.
    res.set("Cache-Control", "private, max-age=1800");
    res.redirect(302, uri);
  } catch (error) {
    throw placesFailure(res, error);
  }
});

const clamp = (value: number | undefined, fallback: number): number =>
  Math.min(640, Math.max(80, Math.round(value || fallback)));

// GET /api/places/static-map?stops=lat,lng|lat,lng&w=640&h=240&theme=light|dark
export const getStaticMap = handleRaw(placeRoutes.staticMap, async ({ query }, req, res) => {
  try {
    const { stops } = query;
    const width = clamp(query.w, 640);
    const height = clamp(query.h, 240);
    const theme = query.theme === "dark" ? "dark" : "light";

    const key = `${stops.map((s) => `${s.lat},${s.lng}`).join("|")}|${width}x${height}|${theme}`;
    let image = mapCache.get(key);
    if (!image) {
      await spendRequestQuota(req);
      image = await fetchStaticMap({ stops, width, height, scale: 2, theme });
      mapCache.set(key, image);
    }

    res.set("Content-Type", image.contentType);
    res.set("Cache-Control", "private, max-age=86400");
    res.send(image.body);
  } catch (error) {
    throw placesFailure(res, error);
  }
});
