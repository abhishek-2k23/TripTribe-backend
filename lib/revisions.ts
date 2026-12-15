// lib/revisions.ts
//
// Bumping a trip's section counters (design.md D-010).
//
// Every write that changes something a client can see calls `bumpRevision`. That does three things
// in one place: increments the counter the sync endpoint reports, emits the single generic
// `trip_changed` socket event that replaces one handler per write, and queues a push for members
// whose app is backgrounded.
//
// A failure here must never fail the request that caused it. The write has already happened; a
// missed bump costs a client one stale section until its next catch-up, which is strictly better
// than a 500 on a save that actually succeeded.

import type { Request } from "express";
import type { Types } from "mongoose";
import { Server } from "socket.io";

import TripRevision, { TRIP_SECTIONS, type TripSection } from "../models/tripRevision.model.ts";
import { notifyTripChanged } from "./push.ts";

export { TRIP_SECTIONS, type TripSection };

/** A trip id as callers hold it: an ObjectId from a document, or a string from a request. */
export type TripIdLike = Types.ObjectId | string;

/** The socket.io server index.ts stores on the app, if there is one. */
export function socketServer(req: Request): Server | undefined {
  const io: unknown = req.app.get("socketio");
  return io instanceof Server ? io : undefined;
}

// Widening, not narrowing: `includes` on the literal tuple only accepts a TripSection.
const isTripSection = (value: unknown): value is TripSection =>
  (TRIP_SECTIONS as readonly unknown[]).includes(value);

export interface BumpOptions {
  /** socket.io server, when the caller has one */
  io?: Server | undefined;
  /** who made the change; they are not notified about it */
  actorId?: TripIdLike | undefined;
}

/**
 * Increments one section's counter, tells connected clients and queues a push.
 * Resolves to the new counter, or null when the bump failed (which never fails the caller).
 */
export async function bumpRevision(
  tripId: TripIdLike,
  section: TripSection,
  { io, actorId }: BumpOptions = {}
): Promise<number | null> {
  // Callers in still-untyped code could pass anything; an unknown section is a programming error.
  if (!isTripSection(section)) {
    throw new Error(`Unknown trip section "${String(section)}"`);
  }

  try {
    const updated = await TripRevision.findOneAndUpdate(
      { trip: tripId },
      { $inc: { [`sections.${section}`]: 1 } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();

    const rev = updated?.sections?.[section] ?? 0;

    io?.to(String(tripId)).emit("trip_changed", { tripId: String(tripId), section, rev });
    notifyTripChanged(tripId, { section, actorId });

    return rev;
  } catch (error) {
    console.error(
      `[sync] couldn't bump ${section} on trip ${String(tripId)}:`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/** The same call from inside a request handler, which already knows the socket server and actor. */
export function bumpRevisionFor(req: Request, tripId: TripIdLike, section: TripSection): Promise<number | null> {
  return bumpRevision(tripId, section, {
    io: socketServer(req),
    actorId: req.user?._id,
  });
}

/** Every counter for a trip, with zeros for sections that have never changed. */
export async function readRevisions(tripId: TripIdLike): Promise<Record<TripSection, number>> {
  const doc = await TripRevision.findOne({ trip: tripId }).lean();
  const counts = doc?.sections;
  return {
    trip: counts?.trip ?? 0,
    members: counts?.members ?? 0,
    itinerary: counts?.itinerary ?? 0,
    expenses: counts?.expenses ?? 0,
    budget: counts?.budget ?? 0,
    checklist: counts?.checklist ?? 0,
    discussion: counts?.discussion ?? 0,
    files: counts?.files ?? 0,
  };
}
