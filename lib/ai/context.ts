// lib/ai/context.ts
//
// Plain, JSON-safe snapshots of a trip for AI steps. Job steps may be memoized and replayed, so
// they pass these snapshots around rather than Mongoose documents, and parse them with
// `TripSnapshot` when a step hands one back.

import { z } from "zod";

import { AiWeatherDay } from "../../contract/ai.ts";
import Checklist from "../../models/checklist.model.ts";
import Itinerary from "../../models/Itinerary.model.ts";
import Trip from "../../models/trip.model.ts";
import { dayId, tripDayIds } from "../itinerary.ts";
import { resolveDestination } from "../places.ts";
import { geocode, getDailyWeather } from "../weather.ts";
import { plannerConfigured } from "./config.ts";
import { JobFailure } from "./errors.ts";

/** A resolved destination as the AI steps use it (a subset of the trip's `place`). */
export const PlaceSnapshot = z.object({
  placeId: z.string().nullish(),
  name: z.string().nullish(),
  address: z.string().nullish(),
  lat: z.number().nullish(),
  lng: z.number().nullish(),
  country: z.string().nullish(),
  admin1: z.string().nullish(),
  types: z.array(z.string()).nullish(),
});
export type PlaceSnapshot = z.infer<typeof PlaceSnapshot>;

const SnapshotActivity = z.object({
  section: z.string(),
  title: z.string(),
  time: z.string().nullable(),
  type: z.string().nullable(),
  location: z.string().nullable(),
  placeId: z.string().nullable(),
  done: z.boolean(),
});

export const TripSnapshot = z.object({
  id: z.string(),
  name: z.string(),
  location: z.string(),
  description: z.string().nullable(),
  /** `YYYY-MM-DD`. */
  startDate: z.string(),
  endDate: z.string(),
  dayIds: z.array(z.string()),
  memberCount: z.number(),
  budget: z.object({
    total: z.number(),
    currency: z.string(),
    categories: z.record(z.string(), z.number().nullish()),
  }),
  place: PlaceSnapshot.nullable(),
  theme: z.string().nullable(),
  itinerary: z.array(z.object({ date: z.string(), activities: z.array(SnapshotActivity) })),
  checklist: z.array(z.object({ name: z.string(), items: z.array(z.string()) })),
});
export type TripSnapshot = z.infer<typeof TripSnapshot>;

/** The trip's `place` as a snapshot: JSON-safe, without the freshness timestamp. */
function placeSnapshot(place: unknown): PlaceSnapshot | null {
  const parsed = PlaceSnapshot.safeParse(place);
  return parsed.success ? parsed.data : null;
}

export async function loadTripSnapshot(tripId: string): Promise<TripSnapshot> {
  const trip = await Trip.findById(tripId).lean();
  if (!trip) throw new JobFailure("TRIP_NOT_FOUND", "This trip no longer exists.");

  const [days, checklist] = await Promise.all([
    Itinerary.find({ trip: trip._id }).sort({ date: 1 }).lean(),
    Checklist.findOne({ tripId: String(trip._id) }).lean(),
  ]);

  // Historical data can hold two documents for one calendar day; present them as one.
  const itineraryByDate = new Map<string, z.input<typeof SnapshotActivity>[]>();
  for (const day of days) {
    const date: string = dayId(day.date);
    const activities = day.sections.flatMap((section) =>
      section.activities.map((activity) => ({
        section: section.section,
        title: activity.title,
        time: activity.time ?? null,
        type: activity.type ?? null,
        location: activity.location ?? null,
        placeId: activity.place?.placeId ?? null,
        done: Boolean(activity.isDone),
      })),
    );
    itineraryByDate.set(date, [...(itineraryByDate.get(date) ?? []), ...activities]);
  }

  return TripSnapshot.parse({
    id: String(trip._id),
    name: trip.name,
    location: trip.location,
    description: trip.description ?? null,
    startDate: dayId(trip.startDate),
    endDate: dayId(trip.endDate),
    dayIds: tripDayIds(trip.startDate, trip.endDate),
    memberCount: trip.members.length,
    budget: {
      total: trip.budget?.total ?? 0,
      currency: trip.budget?.currency ?? "INR",
      categories: trip.budget?.categories ?? {},
    },
    place: placeSnapshot(trip.place),
    theme: trip.theme ?? null,
    itinerary: [...itineraryByDate.entries()].map(([date, activities]) => ({ date, activities })),
    checklist: (checklist?.categories ?? []).map((category) => ({
      name: category.name,
      items: category.items.map((item) => item.title),
    })),
  });
}

/** The trip context given to the chat assistant — compact, so long trips don't crowd the prompt. */
export function chatTripContext(trip: TripSnapshot) {
  return {
    name: trip.name,
    destination: trip.location,
    description: trip.description,
    dates: `${trip.startDate} to ${trip.endDate} (${trip.dayIds.length} days)`,
    travellers: trip.memberCount,
    budget: `${trip.budget.total} ${trip.budget.currency}`,
    itinerary: trip.itinerary.map((day) => ({
      date: day.date,
      plans: day.activities.map((a) => [a.time, a.title, a.type && `(${a.type})`].filter(Boolean).join(" ")),
    })),
    checklist: trip.checklist.map((category) => ({
      category: category.name,
      items: category.items.slice(0, 40),
    })),
  };
}

interface LatLng {
  lat: number;
  lng: number;
}

const hasLatLng = (place: { lat?: unknown; lng?: unknown } | null | undefined): place is LatLng =>
  Boolean(place) && Number.isFinite(place?.lat) && Number.isFinite(place?.lng);

const WeatherResult = z.object({ days: z.array(AiWeatherDay), calls: z.number() });

/**
 * Daily weather for a trip. Uses the trip's resolved place; otherwise resolves it with Google Maps
 * when configured (and saves it to the trip), and only as a last resort uses the strict free-text
 * geocoder — which returns nothing rather than a wrong match. `calls` counts weather API requests.
 */
export async function weatherForTrip(
  trip: Pick<TripSnapshot, "id" | "location" | "dayIds" | "place">,
): Promise<{ days: AiWeatherDay[]; calls: number; placesCalls: number }> {
  let location: LatLng | null = hasLatLng(trip.place) ? trip.place : null;
  let calls = 0;
  let placesCalls = 0;

  if (!location && plannerConfigured()) {
    placesCalls += 1;
    const resolved: unknown = await resolveDestination(trip.location);
    const place = placeSnapshot(resolved);
    if (place && hasLatLng(place)) {
      location = place;
      await Trip.updateOne({ _id: trip.id, place: { $exists: false } }, { $set: { place: resolved } });
    }
  }
  if (!location) {
    calls += 1;
    const geocoded: unknown = await geocode(trip.location);
    const point = placeSnapshot(geocoded);
    location = point && hasLatLng(point) ? point : null;
  }
  if (!location) return { days: [], calls, placesCalls };

  const weather = WeatherResult.parse(
    await getDailyWeather({ lat: location.lat, lng: location.lng, dayIds: trip.dayIds }),
  );
  return { days: weather.days, calls: calls + weather.calls, placesCalls };
}
