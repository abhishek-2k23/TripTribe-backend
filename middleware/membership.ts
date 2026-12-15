// middleware/membership.ts
//
// Trip membership checks (ai-plan §5.1, design.md D-012). Resolves the trip a request is about,
// confirms the signed-in user is a member (optionally with one of `roles`), and exposes the trip
// and the caller's role to the handler through `currentTrip(req)`.
//
// When a request names an itinerary day, the trip is read from that day rather than from a
// client-supplied `tripId`, so a caller can't pair someone else's day with a trip they belong to.

import type { Request, RequestHandler } from "express";
import mongoose, { type Types } from "mongoose";

import { HttpError } from "../lib/http.ts";
import Itinerary from "../models/Itinerary.model.ts";
import Trip, { type TripDocument, type TripRole } from "../models/trip.model.ts";
import { currentUser } from "./auth.ts";

/** A string field from params, body or query; anything else counts as absent. */
function readId(source: unknown, key: string): string | undefined {
  if (typeof source !== "object" || source === null || !(key in source)) return undefined;
  const value: unknown = (source as Record<string, unknown>)[key];
  return typeof value === "string" && value ? value : undefined;
}

async function resolveTripId(req: Request): Promise<string> {
  const itineraryId = readId(req.params, "itineraryId") ?? readId(req.body, "itineraryId");
  if (itineraryId) {
    if (!mongoose.isValidObjectId(itineraryId)) throw new HttpError(400, "Invalid itinerary id");
    const day = await Itinerary.findById(itineraryId).select("trip").lean();
    if (!day) throw new HttpError(404, "Itinerary day not found");
    return String(day.trip);
  }

  const tripId = readId(req.params, "tripId") ?? readId(req.body, "tripId") ?? readId(req.query, "tripId");
  if (!tripId) throw new HttpError(400, "tripId is required");
  if (!mongoose.isValidObjectId(tripId)) throw new HttpError(400, "Invalid trip id");
  return tripId;
}

export const requireTripMember =
  (roles?: readonly TripRole[]): RequestHandler =>
  async (req, res, next) => {
    try {
      const trip = await Trip.findById(await resolveTripId(req));
      if (!trip) throw new HttpError(404, "Trip not found");

      const member = findMember(trip, currentUser(req)._id);
      if (!member) throw new HttpError(403, "You are not part of this trip");
      if (roles && !roles.includes(member.role)) throw new HttpError(403, "You do not have permission");

      req.trip = trip;
      req.tripRole = member.role;
      next();
    } catch (error) {
      next(error);
    }
  };

/** The verified trip and the caller's role, on a route behind `requireTripMember`. */
export function currentTrip(req: Request): { trip: TripDocument; role: TripRole } {
  if (!req.trip || !req.tripRole) {
    throw new Error(`${req.method} ${req.path} reads the trip but isn't behind requireTripMember`);
  }
  return { trip: req.trip, role: req.tripRole };
}

/** For handlers that load a trip themselves (AI routes): the member entry, or undefined. */
export function findMember(
  trip: Pick<TripDocument, "members"> | null | undefined,
  userId: Types.ObjectId | string,
) {
  return trip?.members?.find((m) => m.user.toString() === userId.toString());
}
