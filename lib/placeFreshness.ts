// lib/placeFreshness.ts
//
// Keeping copies of Google place data inside Google's caching window (design.md D-087).
//
// Google lets us store a place ID indefinitely, but coordinates and other place content only for a
// limited time — the same 30 days PlaceCache runs on. Trips, itinerary activities, AI proposals and
// templates each hold a copy, stamped with `fetchedAt`. Once a day the sweep looks at copies older
// than the window: it refreshes them from PlaceCache when someone has looked the place up recently,
// which costs nothing, and otherwise strips them back to the place ID.
//
// A stripped place is filled in again when someone opens what shows it: a trip through
// ensureTripPlace, an itinerary or a template here, spending the viewer's Place Details quota.
// Clients already treat a place without coordinates as "no map", so in between nothing breaks.

import type { Types } from "mongoose";
import type { Server } from "socket.io";

import Itinerary from "../models/Itinerary.model.ts";
import ItineraryProposal from "../models/itineraryProposal.model.ts";
import PlaceCache from "../models/placeCache.model.ts";
import PlanTemplate from "../models/planTemplate.model.ts";
import Trip from "../models/trip.model.ts";
import { CACHE_DAYS, PlacesError, type StoredPlace, fromCacheRow, getPlace, mapsConfigured } from "./places.ts";
import { QuotaExceededError, spendQuota } from "./quota.ts";
import { bumpRevision } from "./revisions.ts";
import { createTtlCache } from "./ttlCache.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = CACHE_DAYS * DAY_MS;
// One open of a long trip shouldn't spend a day's quota; the rest fill in on a later open.
const MAX_LOOKUPS = 20;

// The fields each kind of snapshot holds, besides `placeId` and `fetchedAt`.
type CopiedField = "name" | "address" | "lat" | "lng" | "country" | "admin1" | "types" | "photoRef";
const TRIP_FIELDS: readonly CopiedField[] = ["name", "address", "lat", "lng", "country", "admin1", "types"];
const ACTIVITY_FIELDS: readonly CopiedField[] = ["name", "address", "lat", "lng", "types", "photoRef"];
const PROPOSAL_FIELDS: readonly CopiedField[] = ["name", "address", "lat", "lng"];
const TEMPLATE_FIELDS: readonly CopiedField[] = ["name", "address", "lat", "lng", "country", "admin1", "types", "photoRef"];
const CONTENT_FIELDS: readonly CopiedField[] = [...new Set([...TRIP_FIELDS, ...TEMPLATE_FIELDS])];

/** A stored copy of a place, as any of the models above holds it. */
type PlaceCopy = { placeId?: string | null | undefined; fetchedAt?: Date | null | undefined } & {
  [K in CopiedField]?: unknown;
};

/** A refreshed copy: the place ID, the fields its kind keeps, and when they were fetched. */
interface Snapshot {
  placeId: string;
  name?: string;
  address?: string;
  lat?: number;
  lng?: number;
  country?: string;
  admin1?: string;
  types?: string[];
  /** The place's first photo. */
  photoRef?: string;
  fetchedAt: Date;
}

/** What a stale copy becomes: refreshed, cut back to its ID, or removed (it had no ID). */
type Renewed = Snapshot | { placeId: string; lat?: undefined } | undefined;

const hasContent = (place: PlaceCopy | null | undefined): place is PlaceCopy =>
  Boolean(place) &&
  CONTENT_FIELDS.some((field) => {
    const value = place?.[field];
    return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
  });

/** Holds Google content fetched longer ago than the window allows (or never stamped). */
const isStale = (place: PlaceCopy | null | undefined, cutoff: Date): place is PlaceCopy =>
  hasContent(place) && !(place.fetchedAt && new Date(place.fetchedAt) > cutoff);

/** Stripped by the sweep and waiting for someone to open it. */
const needsLookup = (place: PlaceCopy | null | undefined): place is PlaceCopy & { placeId: string } =>
  Boolean(place?.placeId) && !Number.isFinite(place?.lat);

/** A snapshot of the given fields, rebuilt from a fresh cache entry or Place Details result. */
function snapshot(placeId: string, source: StoredPlace, fields: readonly CopiedField[]): Snapshot {
  const keeps = (field: CopiedField) => fields.includes(field);
  const next: Snapshot = { placeId, fetchedAt: source.fetchedAt ?? new Date() };
  if (keeps("name") && source.name != null) next.name = source.name;
  if (keeps("address") && source.address != null) next.address = source.address;
  if (keeps("lat") && source.lat != null) next.lat = source.lat;
  if (keeps("lng") && source.lng != null) next.lng = source.lng;
  if (keeps("country") && source.country != null) next.country = source.country;
  if (keeps("admin1") && source.admin1 != null) next.admin1 = source.admin1;
  if (keeps("types") && source.types != null) next.types = source.types;
  const photoRef = source.photos?.[0]?.ref;
  if (keeps("photoRef") && photoRef !== undefined) next.photoRef = photoRef;
  return next;
}

/** The refreshed copy when the cache has the place, else just its ID (or nothing, without one). */
function renew(place: PlaceCopy, cache: ReadonlyMap<string, StoredPlace>, fields: readonly CopiedField[]): Renewed {
  if (!place.placeId) return undefined;
  const cached = cache.get(place.placeId);
  if (cached) return snapshot(place.placeId, cached, fields);
  return { placeId: place.placeId };
}

async function freshCache(placeIds: readonly (string | null | undefined)[]): Promise<Map<string, StoredPlace>> {
  const ids = [...new Set(placeIds.filter((id): id is string => Boolean(id)))];
  if (!ids.length) return new Map();
  const rows = await PlaceCache.find({
    placeId: { $in: ids },
    expiresAt: { $gt: new Date() },
    lat: { $type: "number" },
  }).lean();
  return new Map(rows.map((row) => [row.placeId, fromCacheRow(row)]));
}

/** Matches documents where any place under `path` may be stale; callers re-check each one. */
const staleFilter = (path: string, cutoff: Date) => ({
  $or: [
    { [`${path}.fetchedAt`]: { $lt: cutoff } },
    { [`${path}.lat`]: { $exists: true }, [`${path}.fetchedAt`]: { $exists: false } },
  ],
});

export interface SweepCounts {
  refreshed: number;
  stripped: number;
}

const tally = (): SweepCounts => ({ refreshed: 0, stripped: 0 });
const count = (counts: SweepCounts, next: Renewed): void => {
  if (next && Number.isFinite(next.lat)) counts.refreshed += 1;
  else counts.stripped += 1;
};

async function sweepTrips(cutoff: Date): Promise<SweepCounts> {
  const counts = tally();
  const trips = await Trip.find(staleFilter("place", cutoff)).select("place").lean();
  const cache = await freshCache(trips.map((trip) => trip.place?.placeId));

  for (const trip of trips) {
    if (!isStale(trip.place, cutoff)) continue;
    const next = renew(trip.place, cache, TRIP_FIELDS);
    // A stripped trip is looked up again on its next open, without waiting out the weekly retry.
    const refreshed = Boolean(next && Number.isFinite(next.lat));
    const update = next
      ? { $set: { place: next }, ...(refreshed ? {} : { $unset: { placeLookupAt: 1 } }) }
      : { $unset: { place: 1, placeLookupAt: 1 } };
    await Trip.updateOne({ _id: trip._id, "place.fetchedAt": trip.place.fetchedAt ?? { $exists: false } }, update);
    count(counts, next);
  }
  return counts;
}

/** An array element holding a place copy, addressed by its `_id`. */
interface NestedItem {
  _id?: Types.ObjectId | undefined;
  place?: PlaceCopy | null | undefined;
}

/**
 * Activities and proposal activities live in nested arrays, so each is updated by its `_id` through
 * an array filter rather than by saving the document — a member editing that day at the same moment
 * keeps their change. Returns the updates for one document; `target` is the positional path.
 */
async function nestedUpdates(items: readonly NestedItem[], target: string, fields: readonly CopiedField[], cutoff: Date, counts: SweepCounts) {
  const stale = items.flatMap((item) => (item._id && isStale(item.place, cutoff) ? [{ _id: item._id, place: item.place }] : []));
  if (!stale.length) return [];
  const cache = await freshCache(stale.map((item) => item.place.placeId));

  return stale.map((item) => {
    const next = renew(item.place, cache, fields);
    count(counts, next);
    return {
      update: next ? { $set: { [target]: next } } : { $unset: { [target]: 1 as const } },
      arrayFilters: [{ "a._id": item._id }],
    };
  });
}

async function sweepActivities(cutoff: Date): Promise<SweepCounts> {
  const counts = tally();
  const days = await Itinerary.find(staleFilter("sections.activities.place", cutoff))
    .select("sections.activities._id sections.activities.place")
    .lean();
  for (const day of days) {
    const items: NestedItem[] = day.sections.flatMap((section) => section.activities);
    const updates = await nestedUpdates(items, "sections.$[].activities.$[a].place", ACTIVITY_FIELDS, cutoff, counts);
    if (!updates.length) continue;
    await Itinerary.bulkWrite(
      updates.map((op) => ({ updateOne: { filter: { _id: day._id }, ...op } })),
      { ordered: false }
    );
  }
  return counts;
}

async function sweepProposals(cutoff: Date): Promise<SweepCounts> {
  const counts = tally();
  const proposals = await ItineraryProposal.find(staleFilter("days.activities.place", cutoff))
    .select("days.activities._id days.activities.place")
    .lean();
  for (const proposal of proposals) {
    const items: NestedItem[] = proposal.days.flatMap((day) => day.activities);
    const updates = await nestedUpdates(items, "days.$[].activities.$[a].place", PROPOSAL_FIELDS, cutoff, counts);
    if (!updates.length) continue;
    await ItineraryProposal.bulkWrite(
      updates.map((op) => ({ updateOne: { filter: { _id: proposal._id }, ...op } })),
      { ordered: false }
    );
  }
  return counts;
}

/** Template activities have no `_id`, and nobody edits templates concurrently, so these are rewritten whole. */
async function sweepTemplates(cutoff: Date): Promise<SweepCounts> {
  const counts = tally();
  const templates = await PlanTemplate.find({
    $or: [
      staleFilter("destination.place", cutoff),
      staleFilter("itinerary.activities.place", cutoff),
      { "heroImage.fetchedAt": { $lt: cutoff } },
      { "heroImage.photoRef": { $exists: true }, "heroImage.fetchedAt": { $exists: false } },
    ],
  })
    .select("destination.place heroImage itinerary")
    .lean();

  for (const template of templates) {
    const places = [template.destination?.place, ...template.itinerary.flatMap((day) => day.activities.map((a) => a.place))];
    const cache = await freshCache(places.map((place) => place?.placeId));
    const set: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};

    const destination = template.destination?.place;
    if (isStale(destination, cutoff)) {
      const next = renew(destination, cache, TEMPLATE_FIELDS);
      if (next) set["destination.place"] = next;
      else unset["destination.place"] = 1;
      count(counts, next);
    }

    const hero = template.heroImage;
    if (hero?.photoRef && !(hero.fetchedAt && new Date(hero.fetchedAt) > cutoff)) {
      const cached = destination?.placeId ? cache.get(destination.placeId) : undefined;
      const photo = cached?.photos?.[0];
      if (photo) {
        set.heroImage = { photoRef: photo.ref, attributions: photo.attributions, fetchedAt: cached?.fetchedAt };
        counts.refreshed += 1;
      } else {
        // Cards fall back to the archetype banner until someone opens the template.
        unset.heroImage = 1;
        counts.stripped += 1;
      }
    }

    let changed = false;
    const itinerary = template.itinerary.map((day) => ({
      ...day,
      activities: day.activities.map((activity) => {
        if (!isStale(activity.place, cutoff)) return activity;
        changed = true;
        const next = renew(activity.place, cache, TEMPLATE_FIELDS);
        count(counts, next);
        return { ...activity, place: next };
      }),
    }));
    if (changed) set.itinerary = itinerary;

    const update = {
      ...(Object.keys(set).length ? { $set: set } : {}),
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
    };
    if (Object.keys(update).length) await PlanTemplate.updateOne({ _id: template._id }, update);
  }
  return counts;
}

export interface SweepSummary {
  trips: SweepCounts;
  activities: SweepCounts;
  proposals: SweepCounts;
  templates: SweepCounts;
}

/** Refreshes or strips every stored place copy older than the window. Safe to run repeatedly. */
export async function sweepStalePlaces({ now = Date.now() }: { now?: number } = {}): Promise<SweepSummary> {
  const cutoff = new Date(now - WINDOW_MS);
  return {
    trips: await sweepTrips(cutoff),
    activities: await sweepActivities(cutoff),
    proposals: await sweepProposals(cutoff),
    templates: await sweepTemplates(cutoff),
  };
}

/** Runs the sweep a minute after boot and then daily. `PLACE_SWEEP_DISABLED=1` turns it off. */
export function startPlaceSweep(): void {
  if (["1", "true", "yes", "on"].includes((process.env.PLACE_SWEEP_DISABLED ?? "").toLowerCase())) return;
  const run = () =>
    sweepStalePlaces()
      .then((summary) => console.log("[place-sweep]", JSON.stringify(summary)))
      .catch((error: unknown) => console.error("[place-sweep] failed:", error));
  setTimeout(run, 60_000).unref();
  setInterval(run, DAY_MS).unref();
}

// ---------------------------------------------------------------------------------------------
// Lazy refresh

const messageOf = (error: unknown): unknown => (error instanceof Error ? error.message : error);

// Shared lookups per itinerary or template, and a cooldown so a place Google can't resolve isn't
// retried on every open.
const inFlight = new Map<string, Promise<void>>();
const recentlyTried = createTtlCache<true>({ ttlMs: 10 * 60 * 1000, maxEntries: 2000 });

function once(key: string, task: () => Promise<void>): void {
  if (inFlight.has(key) || recentlyTried.get(key)) return;
  recentlyTried.set(key, true);
  inFlight.set(
    key,
    task()
      .catch((error: unknown) => console.warn(`[place-refresh] ${key}:`, messageOf(error)))
      .finally(() => inFlight.delete(key))
  );
}

/**
 * Looks places up again — PlaceCache first, then Place Details on `userId`'s quota. Returns what was
 * found, and the IDs Google no longer knows (a closed or merged place), which callers drop.
 */
async function lookUp(
  placeIds: readonly string[],
  userId: Types.ObjectId | string
): Promise<{ found: Map<string, StoredPlace>; gone: Set<string> }> {
  const found = new Map<string, StoredPlace>();
  const gone = new Set<string>();
  for (const placeId of placeIds.slice(0, MAX_LOOKUPS)) {
    try {
      const { place } = await getPlace(placeId, { spend: () => spendQuota(userId, "placesDetails") });
      if (Number.isFinite(place.lat)) found.set(placeId, place);
    } catch (error) {
      if (error instanceof PlacesError && error.statusCode === 404) {
        gone.add(placeId);
        continue;
      }
      const expected = error instanceof QuotaExceededError || (error instanceof PlacesError && error.code === "PLACES_NOT_CONFIGURED");
      if (!expected) console.warn(`[place-refresh] ${placeId}:`, messageOf(error));
      break;
    }
  }
  return { found, gone };
}

/** An itinerary day as a read returns it, hydrated or lean. */
export interface RefreshableDay {
  _id: Types.ObjectId;
  sections: readonly { activities: readonly NestedItem[] }[];
}

/** After an itinerary read: fills in activities whose place the sweep stripped. Never throws. */
export function refreshItineraryPlaces({
  tripId,
  days,
  userId,
  io,
}: {
  tripId: string;
  days: readonly RefreshableDay[];
  userId: Types.ObjectId | string;
  io?: Server | undefined;
}): void {
  if (!mapsConfigured()) return;
  const pending = days.flatMap((day) =>
    day.sections.flatMap((section) =>
      section.activities.flatMap((activity) =>
        activity._id && needsLookup(activity.place)
          ? [{ dayId: day._id, activityId: activity._id, placeId: activity.place.placeId }]
          : []
      )
    )
  );
  if (!pending.length) return;

  once(`itinerary:${tripId}`, async () => {
    const { found, gone } = await lookUp([...new Set(pending.map((p) => p.placeId))], userId);
    const target = "sections.$[].activities.$[a].place";
    const ops = pending.flatMap((p) => {
      const place = found.get(p.placeId);
      if (!place && !gone.has(p.placeId)) return [];
      return [
        {
          updateOne: {
            filter: { _id: p.dayId },
            update: place
              ? { $set: { [target]: snapshot(p.placeId, place, ACTIVITY_FIELDS) } }
              : { $unset: { [target]: 1 as const } },
            // Only if it's still the stripped copy this read saw.
            arrayFilters: [{ "a._id": p.activityId, "a.place.placeId": p.placeId, "a.place.lat": { $exists: false } }],
          },
        },
      ];
    });
    if (!ops.length) return;
    await Itinerary.bulkWrite(ops, { ordered: false });
    await bumpRevision(tripId, "itinerary", { io });
  });
}

/** A template as a read returns it, hydrated or lean. */
export interface RefreshableTemplate {
  _id: Types.ObjectId;
  destination?: { place?: PlaceCopy | null | undefined } | null | undefined;
  heroImage?: unknown;
  itinerary: readonly { activities: readonly { place?: PlaceCopy | null | undefined }[] }[];
}

/** After a template read: fills in its destination, photo and activity places. Never throws. */
export function refreshTemplatePlaces(template: RefreshableTemplate, userId: Types.ObjectId | string): void {
  if (!mapsConfigured()) return;
  const destination = template.destination?.place;
  const destinationId = needsLookup(destination) || (destination?.placeId && !template.heroImage) ? destination?.placeId : undefined;
  const activityIds = template.itinerary
    .flatMap((day) => day.activities.map((a) => a.place))
    .flatMap((place) => (needsLookup(place) ? [place.placeId] : []));
  if (!destinationId && !activityIds.length) return;

  once(`template:${String(template._id)}`, async () => {
    const ids = [...new Set([...(destinationId ? [destinationId] : []), ...activityIds])];
    const { found, gone } = await lookUp(ids, userId);
    if (!found.size && !gone.size) return;

    // Re-read, so the write starts from the current document rather than the one the request saw.
    const current = await PlanTemplate.findById(template._id).select("destination.place heroImage itinerary").lean();
    if (!current) return;
    const set: Record<string, unknown> = {};

    const currentDestination = current.destination?.place;
    const destinationPlace = currentDestination?.placeId ? found.get(currentDestination.placeId) : undefined;
    if (destinationPlace && needsLookup(currentDestination)) {
      set["destination.place"] = snapshot(currentDestination.placeId, destinationPlace, TEMPLATE_FIELDS);
    }
    const photo = destinationPlace?.photos?.[0];
    if (photo && !current.heroImage) {
      set.heroImage = {
        photoRef: photo.ref,
        attributions: photo.attributions,
        fetchedAt: destinationPlace?.fetchedAt ?? new Date(),
      };
    }

    let changed = false;
    const itinerary = current.itinerary.map((day) => ({
      ...day,
      activities: day.activities.map((activity) => {
        if (!needsLookup(activity.place)) return activity;
        const { placeId } = activity.place;
        if (gone.has(placeId)) {
          changed = true;
          return { ...activity, place: undefined };
        }
        const place = found.get(placeId);
        if (!place) return activity;
        changed = true;
        return { ...activity, place: snapshot(placeId, place, TEMPLATE_FIELDS) };
      }),
    }));
    if (changed) set.itinerary = itinerary;

    if (Object.keys(set).length) await PlanTemplate.updateOne({ _id: template._id }, { $set: set });
  });
}
