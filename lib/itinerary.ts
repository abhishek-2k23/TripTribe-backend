// lib/itinerary.ts
//
// Adding activities, shared by the itinerary route and the AI proposal accept flow.
//
// Day keys (ai-plan §5.2, design.md D-013). One `Itinerary` document holds one calendar day, keyed
// by `date`. Clients have written that key in different shapes: the web stores local midnight
// (18:30Z the previous UTC day, from IST), mobile stores UTC midnight. Matching `date` exactly forks
// a day into two documents. So a date is normalized to the nearest UTC midnight — which maps both
// shapes to the same calendar day for any timezone within ±12h — and an existing document is found
// anywhere in the 24-hour window around that key, so historical local-midnight days keep working.

import type { Types } from "mongoose";

import type { ActivitySource, ActivityType } from "../contract/itinerary.ts";
import { HttpError } from "./http.ts";
import Itinerary, { type ItineraryDocument } from "../models/Itinerary.model.ts";
import PlaceCache from "../models/placeCache.model.ts";
import { PHOTO_REF_PATTERN, PLACE_ID_PATTERN } from "./places.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_DAY_MS = DAY_MS / 2;

/** Anything `new Date()` accepts that a day key can be made from. */
export type DateInput = Date | string | number;

/** The nearest UTC midnight to `value`. A value that isn't a date is a 400. */
export function normalizeDayKey(value: DateInput): Date {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) throw new HttpError(400, "Invalid date");
  return new Date(Math.round(time / DAY_MS) * DAY_MS);
}

/** `YYYY-MM-DD` for the calendar day a stored or submitted date represents. */
export const dayId = (value: DateInput): string => normalizeDayKey(value).toISOString().slice(0, 10);

/** Every calendar day of a trip, inclusive, as `YYYY-MM-DD`. */
export function tripDayIds(startDate: DateInput, endDate: DateInput): string[] {
  const start = normalizeDayKey(startDate).getTime();
  const end = normalizeDayKey(endDate).getTime();
  const ids: string[] = [];
  for (let t = start; t <= end; t += DAY_MS) ids.push(new Date(t).toISOString().slice(0, 10));
  return ids;
}

export function findDay(tripId: Types.ObjectId | string, dateInput: DateInput) {
  const key = normalizeDayKey(dateInput).getTime();
  return Itinerary.findOne({
    trip: tripId,
    date: { $gte: new Date(key - HALF_DAY_MS), $lt: new Date(key + HALF_DAY_MS) },
  }).sort({ createdAt: 1 });
}

/** A structured place as an activity stores it. */
export interface ActivityPlaceFields {
  placeId?: string;
  name?: string;
  address?: string;
  lat?: number;
  lng?: number;
  types?: string[];
  photoRef?: string;
  fetchedAt?: Date;
}

/** The fields an activity is created with; the model fills in the rest. */
export interface ActivityInput {
  title: string;
  time?: string | null;
  location?: string | null;
  type?: ActivityType;
  notes?: string | null;
  attachment?: string | null;
  place?: ActivityPlaceFields;
  estCost?: number;
  durationMin?: number;
  source?: ActivitySource;
  clientRef?: string | null;
}

const finite = (value: unknown): number | undefined =>
  value !== null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : undefined;
const text = (value: unknown, max = 300): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
const field = (source: object, key: string): unknown => Reflect.get(source, key);

/** The first photo's resource name from PlaceCache's free-form `photos` array. */
function firstPhotoRef(photos: unknown): string | undefined {
  if (!Array.isArray(photos)) return undefined;
  const [first]: unknown[] = photos;
  if (typeof first !== "object" || first === null) return undefined;
  const ref = field(first, "ref");
  return typeof ref === "string" ? ref : undefined;
}

/**
 * The `place` a client sent with an activity, grounded in PlaceCache.
 *
 * A picked place went through GET /api/places/search moments earlier, so it's in the cache, and the
 * cached name and coordinates replace whatever the client sent — maps and travel times then work
 * from Google's data, not a client's. A place the cache doesn't know keeps only well-formed fields,
 * and one without usable coordinates is dropped: `location` still carries the text.
 */
export async function groundActivityPlace(input: unknown): Promise<ActivityPlaceFields | undefined> {
  if (!input || typeof input !== "object") return undefined;
  const placeIdText = text(field(input, "placeId"));
  const placeId = placeIdText && PLACE_ID_PATTERN.test(placeIdText) ? placeIdText : undefined;
  const cached = placeId ? await PlaceCache.findOne({ placeId }).lean() : null;
  const source: object = cached ?? input;

  const types = field(source, "types");
  const place: ActivityPlaceFields = {
    placeId,
    name: text(field(source, "name"), 200),
    address: text(field(source, "address")),
    lat: finite(field(source, "lat")),
    lng: finite(field(source, "lng")),
    types: Array.isArray(types)
      ? types.filter((t: unknown): t is string => typeof t === "string").slice(0, 6)
      : undefined,
    photoRef: cached ? firstPhotoRef(cached.photos) : text(field(input, "photoRef")),
    // A place the cache doesn't know was picked from a search moments ago.
    fetchedAt: cached?.fetchedAt ?? new Date(),
  };
  if (place.photoRef && !PHOTO_REF_PATTERN.test(place.photoRef)) place.photoRef = undefined;
  if (place.lat === undefined || place.lng === undefined || Math.abs(place.lat) > 90 || Math.abs(place.lng) > 180) {
    return undefined;
  }
  // Undefined fields are left out when Mongoose stores it.
  return place;
}

/**
 * Adds one activity to a trip day, creating the day or section as needed.
 * With a `clientRef` that already exists in the trip, returns the original instead (`created: false`).
 */
export async function addActivityToDay({
  tripId,
  date,
  section,
  activity,
}: {
  tripId: Types.ObjectId | string;
  date: DateInput;
  section: string;
  activity: ActivityInput;
}): Promise<{ dayPlan: ItineraryDocument; created: boolean }> {
  if (activity.clientRef) {
    const existing = await Itinerary.findOne({
      trip: tripId,
      "sections.activities.clientRef": activity.clientRef,
    });
    if (existing) return { dayPlan: existing, created: false };
  }

  const dayPlan = await findDay(tripId, date);

  if (!dayPlan) {
    const created = await Itinerary.create({
      trip: tripId,
      date: normalizeDayKey(date),
      sections: [{ section, activities: [activity] }],
    });
    return { dayPlan: created, created: true };
  }

  const existingSection = dayPlan.sections.find((s) => s.section === section);
  if (existingSection) existingSection.activities.push(activity);
  else dayPlan.sections.push({ section, activities: [activity] });

  await dayPlan.save();
  return { dayPlan, created: true };
}
