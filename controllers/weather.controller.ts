// controllers/weather.controller.ts
//
// Daily weather through the backend (ai-plan §4). Open-Meteo needs no key, but going through here
// gets the 3-hour cache in lib/weather.ts, one place to resolve a trip's location, and the same
// forecast / "typical for the season" split the AI planner uses.

import mongoose from "mongoose";
import type { Server } from "socket.io";

import { type WeatherLocation, weatherRoutes } from "../contract/weather.ts";
import { HttpError, handle, success } from "../lib/http.ts";
import { dayId, tripDayIds } from "../lib/itinerary.ts";
import { socketServer } from "../lib/revisions.ts";
import { type PlaceableTrip, ensureTripPlace } from "../lib/tripPlace.ts";
import { geocode, getDailyWeather } from "../lib/weather.ts";
import { currentUser } from "../middleware/auth.ts";
import { findMember } from "../middleware/membership.ts";
import { spendRequestQuota, withQuotaStatus } from "../middleware/quota.ts";
import Trip from "../models/trip.model.ts";

const MAX_DAYS = 31;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

type Located = Omit<WeatherLocation, "elevation">;

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Where a trip's weather comes from: its place, a fresh resolve, or the strict geocoder (D-061). */
async function tripLocation(trip: PlaceableTrip, io: Server | undefined): Promise<Located | null> {
  const place = trip.place && Number.isFinite(trip.place.lat) ? trip.place : await ensureTripPlace(trip, { io });
  if (place && isFiniteNumber(place.lat) && isFiniteNumber(place.lng)) {
    return { name: place.name, lat: place.lat, lng: place.lng, source: "place" };
  }
  const match = await geocode(trip.location).catch(() => null);
  return match ? { name: match.name, lat: match.lat, lng: match.lng, source: "geocoder" } : null;
}

// GET /api/weather?tripId=   or   GET /api/weather?lat=&lng=&from=YYYY-MM-DD&to=YYYY-MM-DD
export const getWeather = handle(weatherRoutes.get, async ({ query }, req, res) => {
  try {
    const { tripId } = query;
    let location: Located | null;
    let dayIds: string[];

    if (tripId) {
      if (!mongoose.isValidObjectId(tripId)) throw new HttpError(400, "Invalid trip id");
      const trip = await Trip.findById(tripId);
      if (!trip) throw new HttpError(404, "Trip not found");
      if (!findMember(trip, currentUser(req)._id)) throw new HttpError(403, "You are not part of this trip");

      await spendRequestQuota(req);
      location = await tripLocation(trip, socketServer(req));
      dayIds = tripDayIds(trip.startDate, trip.endDate).slice(0, MAX_DAYS);
    } else {
      const { lat, lng } = query;
      if (lat === undefined || lng === undefined || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        throw new HttpError(400, "Send tripId, or lat and lng");
      }
      const from = query.from ?? dayId(new Date());
      const to = query.to ?? from;
      if (!DATE_PATTERN.test(from) || !DATE_PATTERN.test(to) || to < from) {
        throw new HttpError(400, "from and to must be YYYY-MM-DD, with to on or after from");
      }
      dayIds = tripDayIds(from, to);
      if (dayIds.length > MAX_DAYS) throw new HttpError(400, `At most ${MAX_DAYS} days at a time`);

      await spendRequestQuota(req);
      location = { name: null, lat, lng, source: "coordinates" };
    }

    if (!location) return success({ location: null, days: [] });

    let weather;
    try {
      weather = await getDailyWeather({ lat: location.lat, lng: location.lng, dayIds });
    } catch (error) {
      console.warn("[weather] upstream failure:", error instanceof Error ? error.message : error);
      throw new HttpError(502, "The weather service couldn't be reached. Try again later.");
    }

    res.set("Cache-Control", "private, max-age=1800");
    return success({ location: { ...location, elevation: weather.elevation }, days: weather.days });
  } catch (error) {
    throw withQuotaStatus(res, error);
  }
});
