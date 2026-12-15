// lib/tripPlace.ts
//
// Resolving a trip's structured destination and archetype (ai-plan §3.1).
//
// Existing trips carry only free-text `location`, and the web keeps writing only that. Rather than
// migrate, `place` is backfilled lazily, the first time a trip is opened after this shipped, and
// `theme` is derived at the same moment from the place, the travel months and the typical climate.
// A location Google can't match is retried at most once a week, so an unresolvable trip doesn't
// spend a Places call on every open.

import type { Types } from "mongoose";
import type { Server } from "socket.io";
import { z } from "zod";

import type { TripTheme } from "../contract/places.ts";
import Trip, { type TripFields } from "../models/trip.model.ts";
import { tripDayIds } from "./itinerary.ts";
import { destinationSnapshot, getPlace, mapsConfigured, resolveDestination } from "./places.ts";
import { bumpRevision } from "./revisions.ts";
import { deriveDestinationTheme, type ThemeClimate } from "./theme.ts";
import { getDailyWeather } from "./weather.ts";

const RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
// Climate for the theme only needs the flavour of the trip, not every day of a long one.
const CLIMATE_DAYS = 14;

/** A trip's stored destination (models/trip.model.ts `place`). */
export type DestinationPlace = NonNullable<TripFields["place"]>;

/**
 * A destination snapshot from lib/places.ts, checked before it is stored: it is built from a Google
 * response, and a trip's `place` is read by every client.
 */
const PlaceSnapshot = z.object({
  placeId: z.string().optional(),
  name: z.string().optional(),
  address: z.string().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  country: z.string().optional(),
  admin1: z.string().optional(),
  types: z.array(z.string()).default([]),
  fetchedAt: z.date().optional(),
});

function toDestination(snapshot: unknown): DestinationPlace | null {
  const parsed = PlaceSnapshot.safeParse(snapshot);
  if (!parsed.success) {
    console.warn("[trip-place] ignoring a malformed destination:", parsed.error.issues[0]?.message);
    return null;
  }
  return parsed.data;
}

/** What resolving reads from a trip: a hydrated document or a lean one. */
export type PlaceableTrip = Pick<TripFields, "location" | "place" | "theme" | "startDate" | "endDate"> & {
  _id: Types.ObjectId;
};

export interface EnsurePlaceOptions {
  io?: Server | undefined;
}

const inFlight = new Map<string, Promise<DestinationPlace | null>>();

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const statusOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "statusCode" in error ? error.statusCode : undefined;

/** The trip's typical weather and elevation, or null when Open-Meteo is unreachable. */
async function climateFor(place: DestinationPlace, trip: PlaceableTrip): Promise<ThemeClimate | null> {
  try {
    const dayIds = tripDayIds(trip.startDate, trip.endDate).slice(0, CLIMATE_DAYS);
    return await getDailyWeather({ lat: place.lat, lng: place.lng, dayIds });
  } catch (error) {
    console.warn(`[trip-place] climate unavailable for ${String(trip._id)}:`, messageOf(error));
    return null;
  }
}

export async function themeForPlace(place: DestinationPlace, trip: PlaceableTrip): Promise<TripTheme | null> {
  const climate = await climateFor(place, trip);
  return deriveDestinationTheme({ place, startDate: trip.startDate, endDate: trip.endDate, climate });
}

/**
 * A destination the place sweep cut back to its ID (lib/placeFreshness.ts) is fetched by that ID:
 * Place Details is cheaper than a text search and can't land on a different place.
 */
async function lookUpStripped(placeId: string | null | undefined): Promise<DestinationPlace | null> {
  if (!placeId) return null;
  try {
    const { place } = await getPlace(placeId);
    return Number.isFinite(place.lat) ? toDestination(destinationSnapshot(place)) : null;
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
    return null;
  }
}

async function resolve(trip: PlaceableTrip, { io }: EnsurePlaceOptions = {}): Promise<DestinationPlace | null> {
  const claimed = await Trip.updateOne(
    {
      _id: trip._id,
      "place.lat": { $exists: false },
      $or: [{ placeLookupAt: { $exists: false } }, { placeLookupAt: { $lt: new Date(Date.now() - RETRY_AFTER_MS) } }],
    },
    { $set: { placeLookupAt: new Date() } }
  );
  // Someone else resolved it, or tried recently.
  if (!claimed.modifiedCount) return null;

  const place = (await lookUpStripped(trip.place?.placeId)) ?? toDestination(await resolveDestination(trip.location));
  if (!place) return null;

  const update: { place: DestinationPlace; theme?: TripTheme } = { place };
  // An AI plan's theme is built from far more evidence; never overwrite it.
  if (!trip.theme) {
    const theme = await themeForPlace(place, trip);
    if (theme) update.theme = theme;
  }

  await Trip.updateOne({ _id: trip._id, "place.lat": { $exists: false } }, { $set: update });
  await bumpRevision(trip._id, "trip", { io });
  return place;
}

/**
 * Makes sure the trip has a `place`, resolving it from `location` if it hasn't been tried lately.
 * Never throws: a trip without a place still works everywhere, just without maps or weather.
 * Concurrent calls for the same trip share one lookup.
 */
export async function ensureTripPlace(
  trip: PlaceableTrip,
  options?: EnsurePlaceOptions
): Promise<DestinationPlace | null> {
  if (trip.place && Number.isFinite(trip.place.lat)) return trip.place;
  if (!mapsConfigured() || !trip.location) return null;

  const key = String(trip._id);
  let pending = inFlight.get(key);
  if (!pending) {
    pending = resolve(trip, options)
      .catch((error: unknown) => {
        console.warn(`[trip-place] couldn't resolve "${trip.location}" for ${key}:`, messageOf(error));
        return null;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}
