// lib/places.ts
//
// Google Maps Platform adapter: Places (New) Text Search, Place Details and Place Photos, Routes
// computeRoutes, and the Maps Static API. Server key only (design.md D-003) — every client reaches
// these through a backend proxy. Results are cached in PlaceCache.
//
// Billing notes (confirm against the current SKU list):
//  - The AI search uses opening hours and price level, which are Enterprise-tier fields. They're what
//    lets validation catch closed places, so they're kept deliberately.
//  - The place picker and destination lookups ask only for Pro-tier fields (name, address, location,
//    types, address components, photos), so typing into a search box never bills at Enterprise.
//  - Travel times use one computeRoutes call per day with intermediate waypoints, whose legs give the
//    consecutive stop-to-stop durations — cheaper than a Route Matrix, which bills every pair.
//
// Every Google response is `unknown` until it has been parsed by the schemas below.

import crypto from "node:crypto";

import type { AnyBulkWriteOperation } from "mongoose";
import { z } from "zod";

import { PHOTO_REF_PATTERN, PLACE_ID_PATTERN, PlacePhoto } from "../contract/places.ts";
import PlaceCache, { type PlaceCacheFields } from "../models/placeCache.model.ts";

export { PHOTO_REF_PATTERN, PLACE_ID_PATTERN };
export type { PlacePhoto };

const SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
const DETAILS_URL = "https://places.googleapis.com/v1/places";
const PHOTO_URL = "https://places.googleapis.com/v1";
const ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
const STATIC_MAP_URL = "https://maps.googleapis.com/maps/api/staticmap";

// Google's terms let us keep a place ID indefinitely but other place content only for a limited
// window. Copies outside PlaceCache carry `fetchedAt` and are swept on the same clock
// (lib/placeFreshness.ts).
export const CACHE_DAYS = 30;

const SEARCH_FIELDS = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.location",
  "places.types",
  "places.priceLevel",
  "places.rating",
  "places.regularOpeningHours",
].join(",");

/** Pro-tier only: what a place picker and a destination lookup need, and nothing billed above it. */
const BASIC_PLACE_FIELDS = ["id", "displayName", "formattedAddress", "location", "types", "addressComponents", "photos"];

const PICKER_FIELDS = BASIC_PLACE_FIELDS.map((field) => `places.${field}`).join(",");
const DETAILS_FIELDS = BASIC_PLACE_FIELDS.join(",");

const PRICE_LEVELS: Readonly<Record<string, number>> = {
  PRICE_LEVEL_FREE: 0,
  PRICE_LEVEL_INEXPENSIVE: 1,
  PRICE_LEVEL_MODERATE: 2,
  PRICE_LEVEL_EXPENSIVE: 3,
  PRICE_LEVEL_VERY_EXPENSIVE: 4,
};

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

/**
 * A failed Maps call. `statusCode` is what a client should get: 503 with
 * `code: "PLACES_NOT_CONFIGURED"` when there is no usable key, 404 for an id or photo Google
 * doesn't know, 502 for an outage.
 */
export class PlacesError extends Error {
  readonly statusCode: number;
  readonly code: "PLACES_NOT_CONFIGURED" | undefined;
  readonly retryable: boolean;
  /** Google's own status, when it answered. */
  readonly status: number | undefined;

  constructor(
    message: string,
    {
      statusCode,
      code,
      retryable = false,
      status,
    }: { statusCode: number; code?: "PLACES_NOT_CONFIGURED"; retryable?: boolean; status?: number }
  ) {
    super(message);
    this.name = "PlacesError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

function mapsKey(): string {
  const key = process.env.GOOGLE_MAPS_SERVER_KEY;
  if (!key) throw new PlacesError("Google Maps is not configured", { statusCode: 503, code: "PLACES_NOT_CONFIGURED" });
  return key;
}

export const mapsConfigured = (): boolean => Boolean(process.env.GOOGLE_MAPS_SERVER_KEY);

/* ------------------------------------------------------------------ *
 * Google responses
 * ------------------------------------------------------------------ */

const GoogleError = z.object({ error: z.object({ message: z.string().optional() }).optional() });

const GooglePhoto = z.object({
  name: z.string().optional(),
  widthPx: z.number().optional(),
  heightPx: z.number().optional(),
  authorAttributions: z
    .array(z.object({ displayName: z.string().optional(), uri: z.string().optional() }))
    .optional(),
});

/** A moment in a weekly opening period. Day 0 is Sunday. */
const PeriodPoint = z.looseObject({ day: z.number(), hour: z.number(), minute: z.number().optional() });

const OpeningPeriod = z.looseObject({ open: PeriodPoint.optional(), close: PeriodPoint.optional() });
export type OpeningPeriod = z.infer<typeof OpeningPeriod>;

export const OpeningHours = z.object({
  /** A period without `close` is open around the clock. */
  periods: z.array(OpeningPeriod),
  weekdayDescriptions: z.array(z.string()),
});
export type OpeningHours = z.infer<typeof OpeningHours>;

const GooglePlace = z.object({
  id: z.string().optional(),
  displayName: z.object({ text: z.string().optional() }).optional(),
  formattedAddress: z.string().optional(),
  location: z.object({ latitude: z.number().optional(), longitude: z.number().optional() }).optional(),
  types: z.array(z.string()).optional(),
  addressComponents: z
    .array(z.object({ longText: z.string().optional(), types: z.array(z.string()).optional() }))
    .optional(),
  priceLevel: z.string().optional(),
  rating: z.number().optional(),
  regularOpeningHours: z
    .object({ periods: z.array(OpeningPeriod).optional(), weekdayDescriptions: z.array(z.string()).optional() })
    .optional(),
  photos: z.array(GooglePhoto).optional(),
});
type GooglePlace = z.infer<typeof GooglePlace>;

/** Places are parsed one by one, so one malformed result doesn't sink a search. */
const SearchResponse = z.object({ places: z.array(z.unknown()).optional() });

const RoutesResponse = z.object({
  routes: z
    .array(
      z.object({
        legs: z.array(z.object({ duration: z.string().optional(), distanceMeters: z.number().optional() })).optional(),
      })
    )
    .optional(),
});

const PhotoMediaResponse = z.object({ photoUri: z.string().optional() });

function parseGoogle<S extends z.ZodType>(schema: S, data: unknown, what: string): z.output<S> {
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  throw new PlacesError(`Google Maps sent an unexpected ${what}: ${parsed.error.issues[0]?.message}`, {
    statusCode: 502,
  });
}

interface GoogleRequest {
  body?: unknown;
  fieldMask?: string;
  method?: "GET" | "POST";
}

async function callGoogle(url: string, { body, fieldMask, method = body ? "POST" : "GET" }: GoogleRequest = {}): Promise<unknown> {
  const response = await fetch(url, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      "X-Goog-Api-Key": mapsKey(),
      ...(fieldMask ? { "X-Goog-FieldMask": fieldMask } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });

  const text = await response.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  if (!response.ok) {
    const detail = GoogleError.safeParse(data);
    const message = `Google Maps ${response.status}: ${(detail.success ? detail.data.error?.message : undefined) ?? "request failed"}`;
    const retryable = response.status === 429 || response.status >= 500;
    if (response.status === 401 || response.status === 403) {
      // The API isn't enabled for this key's project, or the key's restrictions exclude it. That's
      // configuration, so clients get the same answer as for a missing key and the log says why.
      console.error(`[places] ${message}`);
      throw new PlacesError(message, { statusCode: 503, code: "PLACES_NOT_CONFIGURED", retryable, status: response.status });
    }
    // A bad place id or photo name is the caller's mistake, not an outage.
    const statusCode = response.status === 400 || response.status === 404 ? 404 : 502;
    throw new PlacesError(message, { statusCode, retryable, status: response.status });
  }
  return data;
}

/* ------------------------------------------------------------------ *
 * Our shape
 * ------------------------------------------------------------------ */

/**
 * A Google place in our shape. Keys whose field wasn't requested stay `undefined`, so caching a
 * Pro-tier lookup never erases the Enterprise-tier hours an AI search stored for the same place.
 */
export interface Place {
  placeId: string;
  name: string;
  address: string;
  lat?: number | undefined;
  lng?: number | undefined;
  types: string[];
  country?: string | undefined;
  /** State or province. */
  admin1?: string | undefined;
  /** 0 (free) to 4; null for a level Google added after this was written. */
  priceLevel?: number | null | undefined;
  rating?: number | undefined;
  openingHours?: OpeningHours | undefined;
  /** Up to three. */
  photos?: PlacePhoto[] | undefined;
}

/**
 * A place as `getPlace` returns it: a PlaceCache entry, or a fresh lookup merged over one. Fields a
 * cache entry may lack are optional.
 */
export interface StoredPlace {
  placeId: string;
  name?: string | null | undefined;
  address?: string | null | undefined;
  lat?: number | null | undefined;
  lng?: number | null | undefined;
  types?: string[] | null | undefined;
  country?: string | null | undefined;
  admin1?: string | null | undefined;
  priceLevel?: number | null | undefined;
  rating?: number | null | undefined;
  openingHours?: OpeningHours | null | undefined;
  photos?: PlacePhoto[] | undefined;
  fetchedAt?: Date | null | undefined;
}

function addressPart(components: GooglePlace["addressComponents"], type: string): string | undefined {
  return components?.find((component) => component.types?.includes(type))?.longText ?? undefined;
}

/** Up to three photo references, with the attributions Google requires wherever a photo is shown. */
function toPhotos(raw: NonNullable<GooglePlace["photos"]>): PlacePhoto[] {
  return raw.slice(0, 3).flatMap((photo) =>
    photo.name
      ? [
          {
            ref: photo.name,
            width: photo.widthPx ?? null,
            height: photo.heightPx ?? null,
            attributions: (photo.authorAttributions ?? []).map((author) => ({
              name: author.displayName ?? "",
              uri: author.uri ?? null,
            })),
          },
        ]
      : []
  );
}

function toPlace(raw: GooglePlace, fallbackId = ""): Place {
  return {
    placeId: raw.id ?? fallbackId,
    name: raw.displayName?.text ?? "",
    address: raw.formattedAddress ?? "",
    lat: raw.location?.latitude,
    lng: raw.location?.longitude,
    types: raw.types ?? [],
    country: addressPart(raw.addressComponents, "country"),
    admin1: addressPart(raw.addressComponents, "administrative_area_level_1"),
    priceLevel: raw.priceLevel === undefined ? undefined : (PRICE_LEVELS[raw.priceLevel] ?? null),
    rating: raw.rating,
    openingHours: raw.regularOpeningHours
      ? {
          periods: raw.regularOpeningHours.periods ?? [],
          weekdayDescriptions: raw.regularOpeningHours.weekdayDescriptions ?? [],
        }
      : undefined,
    photos: raw.photos ? toPhotos(raw.photos) : undefined,
  };
}

/** The places in a search response that parse and have an id and coordinates. */
function placesFrom(data: unknown): Place[] {
  const { places = [] } = parseGoogle(SearchResponse, data, "search response");
  return places.flatMap((raw) => {
    const parsed = GooglePlace.safeParse(raw);
    if (!parsed.success) {
      console.warn("[places] skipping a malformed place:", parsed.error.issues[0]?.message);
      return [];
    }
    const place = toPlace(parsed.data);
    return place.placeId && Number.isFinite(place.lat) ? [place] : [];
  });
}

/** The keys of `object` whose value is defined. */
function definedOnly<T extends object>(object: T): Partial<T> {
  // Only drops entries, so every remaining key keeps its type from T.
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** `photos` and `openingHours` are Mixed in PlaceCache, so a cached copy is parsed before use. */
const CachedPhotos = z.array(PlacePhoto);

/** A PlaceCache row's photos: the stored list, or undefined when it's absent or unreadable (refetch). */
export function cachedPhotos(value: unknown): PlacePhoto[] | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = CachedPhotos.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function cachedOpeningHours(value: unknown): OpeningHours | null {
  const parsed = OpeningHours.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A PlaceCache row (hydrated or lean) as a StoredPlace. */
export function fromCacheRow(row: PlaceCacheFields): StoredPlace {
  return {
    placeId: row.placeId,
    name: row.name,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    types: row.types,
    country: row.country,
    admin1: row.admin1,
    priceLevel: row.priceLevel,
    rating: row.rating,
    openingHours: cachedOpeningHours(row.openingHours),
    photos: cachedPhotos(row.photos),
    fetchedAt: row.fetchedAt,
  };
}

async function cachePlaces(places: readonly Place[]): Promise<void> {
  if (!places.length) return;
  const expiresAt = new Date(Date.now() + CACHE_DAYS * 24 * 60 * 60 * 1000);
  const ops: AnyBulkWriteOperation<PlaceCacheFields>[] = places.map((place) => ({
    updateOne: {
      filter: { placeId: place.placeId },
      update: { $set: { ...definedOnly(place), fetchedAt: new Date(), expiresAt } },
      upsert: true,
    },
  }));
  try {
    await PlaceCache.bulkWrite(ops, { ordered: false });
  } catch (error) {
    console.warn("[places] cache write failed:", error instanceof Error ? error.message : error);
  }
}

/** A point to bias results toward. Ignored unless both coordinates are finite. */
export interface NearPoint {
  lat?: number | null | undefined;
  lng?: number | null | undefined;
}

const locationBias = (near: NearPoint | null | undefined, radiusMeters: number) =>
  near && typeof near.lat === "number" && typeof near.lng === "number" && Number.isFinite(near.lat) && Number.isFinite(near.lng)
    ? {
        locationBias: {
          circle: {
            center: { latitude: near.lat, longitude: near.lng },
            radius: Math.min(radiusMeters, 50_000),
          },
        },
      }
    : {};

/* ------------------------------------------------------------------ *
 * Lookups
 * ------------------------------------------------------------------ */

/** The AI planner's candidate search: Enterprise fields, so validation can check hours. */
export async function searchPlaces({
  query,
  near,
  radiusMeters = 30_000,
  pageSize = 20,
}: {
  query: string;
  near?: NearPoint | null | undefined;
  radiusMeters?: number;
  pageSize?: number;
}): Promise<Place[]> {
  const data = await callGoogle(SEARCH_URL, {
    body: { textQuery: query, pageSize, languageCode: "en", ...locationBias(near, radiusMeters) },
    fieldMask: SEARCH_FIELDS,
  });
  const places = placesFrom(data);
  await cachePlaces(places);
  return places;
}

/** The place picker's search: Pro fields only, a handful of results, biased toward the trip. */
export async function searchPlacesForPicker({
  query,
  near,
  pageSize = 8,
}: {
  query: string;
  near?: NearPoint | null | undefined;
  pageSize?: number;
}): Promise<Place[]> {
  const data = await callGoogle(SEARCH_URL, {
    body: { textQuery: query, pageSize, languageCode: "en", ...locationBias(near, 40_000) },
    fieldMask: PICKER_FIELDS,
  });
  const places = placesFrom(data);
  await cachePlaces(places);
  return places;
}

/**
 * A place from the cache when it's still fresh, otherwise from Place Details (and then cached).
 * `spend` runs right before the Google call, so a cache hit costs no quota.
 */
export async function getPlace(
  placeId: string,
  { spend }: { spend?: () => Promise<unknown> } = {}
): Promise<{ place: StoredPlace; cached: boolean }> {
  const row = await PlaceCache.findOne({ placeId, expiresAt: { $gt: new Date() } }).lean();
  const cached = row ? fromCacheRow(row) : null;
  // An entry written by an AI search has no photos field; one lookup fills it in.
  if (cached && Number.isFinite(cached.lat) && cached.photos !== undefined) return { place: cached, cached: true };

  await spend?.();
  const raw = await callGoogle(`${DETAILS_URL}/${encodeURIComponent(placeId)}`, { fieldMask: DETAILS_FIELDS });
  const place = toPlace(parseGoogle(GooglePlace, raw, "place"), placeId);
  await cachePlaces([place]);
  return { place: { ...cached, ...definedOnly(place), placeId: place.placeId, fetchedAt: new Date() }, cached: false };
}

/** The fields a trip stores about its destination (models/trip.model.ts `place`). */
export interface DestinationSnapshot {
  placeId?: string;
  name?: string;
  address?: string;
  lat?: number;
  lng?: number;
  country?: string;
  admin1?: string;
  types: string[];
  fetchedAt: Date;
}

/** A place's destination fields, without empty ones. */
export function destinationSnapshot(place: StoredPlace): DestinationSnapshot {
  const snapshot: DestinationSnapshot = { types: place.types ?? [], fetchedAt: place.fetchedAt ?? new Date() };
  if (place.placeId) snapshot.placeId = place.placeId;
  if (place.name != null) snapshot.name = place.name;
  if (place.address != null) snapshot.address = place.address;
  if (place.lat != null) snapshot.lat = place.lat;
  if (place.lng != null) snapshot.lng = place.lng;
  if (place.country != null) snapshot.country = place.country;
  if (place.admin1 != null) snapshot.admin1 = place.admin1;
  return snapshot;
}

/** The trip's destination as a structured place, or null if nothing matches. */
export async function resolveDestination(query: string): Promise<DestinationSnapshot | null> {
  const data = await callGoogle(SEARCH_URL, {
    body: { textQuery: query, pageSize: 1, languageCode: "en" },
    fieldMask: PICKER_FIELDS,
  });
  const { places = [] } = parseGoogle(SearchResponse, data, "search response");
  if (places[0] === undefined) return null;
  const place = toPlace(parseGoogle(GooglePlace, places[0], "place"));
  await cachePlaces([place]);
  return destinationSnapshot(place);
}

/** Driving minutes between consecutive stops, in order. One API call. */
export async function computeLegMinutes(stops: readonly { lat: number; lng: number }[]): Promise<number[]> {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (stops.length < 2 || !first || !last) return [];
  const waypoint = (stop: { lat: number; lng: number }) => ({
    location: { latLng: { latitude: stop.lat, longitude: stop.lng } },
  });
  const data = await callGoogle(ROUTES_URL, {
    body: {
      origin: waypoint(first),
      destination: waypoint(last),
      intermediates: stops.slice(1, -1).map(waypoint),
      travelMode: "DRIVE",
      routingPreference: "TRAFFIC_UNAWARE",
    },
    fieldMask: "routes.legs.duration,routes.legs.distanceMeters",
  });
  const legs = parseGoogle(RoutesResponse, data, "route").routes?.[0]?.legs ?? [];
  return legs.map((leg) => Math.round(parseInt(leg.duration ?? "0s", 10) / 60));
}

/**
 * A short-lived, key-free image URL for a place photo. Google serves the bytes from its own CDN, so
 * the client is redirected there rather than streamed through this server.
 */
export async function getPhotoUri(photoRef: string, { maxWidthPx = 800 }: { maxWidthPx?: number } = {}): Promise<string> {
  const params = new URLSearchParams({ maxWidthPx: String(maxWidthPx), skipHttpRedirect: "true" });
  const data = await callGoogle(`${PHOTO_URL}/${photoRef}/media?${params}`);
  const { photoUri } = parseGoogle(PhotoMediaResponse, data, "photo");
  if (!photoUri) throw new PlacesError("Photo not available", { statusCode: 404 });
  return photoUri;
}

// Maps Static API ---------------------------------------------------------------------------------

const MARKER_LABELS = "123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// Nocturne Expedition (design.md D-053): a muted night basemap, so a map strip doesn't glare in dark mode.
const DARK_STYLE = [
  "element:geometry|color:0x1d2330",
  "element:labels.text.fill|color:0x8a93a6",
  "element:labels.text.stroke|color:0x1d2330",
  "feature:road|element:geometry|color:0x2c3444",
  "feature:road.highway|element:geometry|color:0x3a4356",
  "feature:water|element:geometry|color:0x0f1622",
  "feature:poi|visibility:off",
  "feature:transit|visibility:off",
];
const LIGHT_STYLE = ["feature:poi.business|visibility:off", "feature:transit|visibility:off"];

/**
 * Signs a Static Maps URL when a signing secret is configured. Google recommends signing for any
 * key used with the Static API; unsigned requests work but are capped lower.
 */
function signUrl(url: string): string {
  const secret = process.env.GOOGLE_MAPS_SIGNING_SECRET;
  if (!secret) return url;
  const { pathname, search } = new URL(url);
  const key = Buffer.from(secret.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const signature = crypto
    .createHmac("sha1", key)
    .update(pathname + search)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return `${url}&signature=${signature}`;
}

export interface StaticMapOptions {
  /** Already validated by the caller. */
  stops: readonly { lat: number; lng: number }[];
  width: number;
  height: number;
  scale: number;
  theme: "light" | "dark";
  color?: string;
}

/**
 * The Static Maps request for a set of stops: numbered markers in order, joined by a line when there
 * is more than one.
 */
export function staticMapUrl({ stops, width, height, scale, theme, color = "0x0E7C86" }: StaticMapOptions): string {
  const params = new URLSearchParams({ size: `${width}x${height}`, scale: String(scale), format: "png" });
  const point = (stop: { lat: number; lng: number }) => `${stop.lat},${stop.lng}`;

  stops.forEach((stop, index) => {
    params.append("markers", `color:${color}|label:${MARKER_LABELS[index] ?? ""}|${point(stop)}`);
  });
  if (stops.length > 1) {
    params.append("path", `color:${color}CC|weight:4|${stops.map(point).join("|")}`);
  } else {
    params.set("zoom", "15");
  }
  for (const style of theme === "dark" ? DARK_STYLE : LIGHT_STYLE) params.append("style", style);

  params.set("key", mapsKey());
  return signUrl(`${STATIC_MAP_URL}?${params}`);
}

export interface StaticMapImage {
  body: Buffer;
  contentType: string;
}

/** The PNG for a static map. */
export async function fetchStaticMap(options: StaticMapOptions): Promise<StaticMapImage> {
  const response = await fetch(staticMapUrl(options), { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    const message = `Static map ${response.status}: ${(await response.text()).slice(0, 200)}`;
    if (response.status === 401 || response.status === 403) {
      // Maps Static API not enabled for the key, or excluded by its restrictions (see callGoogle).
      console.error(`[places] ${message}`);
      throw new PlacesError(message, { statusCode: 503, code: "PLACES_NOT_CONFIGURED", status: response.status });
    }
    throw new PlacesError(message, {
      statusCode: 502,
      retryable: response.status === 429 || response.status >= 500,
      status: response.status,
    });
  }
  return {
    body: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get("content-type") ?? "image/png",
  };
}
