// contract/sync.ts — per-section revision counters for reconnect / foreground catch-up (design.md D-010).
//
// Every write bumps the counter of the section it changed and emits `trip_changed { tripId, section,
// rev }`. On socket reconnect and on app foreground a client reads all counters once and refetches
// only the sections whose number moved.

import { z } from "zod";

import { Id, ok, route } from "./http.ts";

/** The units a client refetches independently. */
export const TRIP_SECTIONS = [
  "trip",
  "members",
  "itinerary",
  "expenses",
  "budget",
  "checklist",
  "discussion",
  "files",
] as const;
export const TripSection = z.enum(TRIP_SECTIONS);
export type TripSection = z.infer<typeof TripSection>;

/** Every section's counter; a section that has never changed is 0. */
export const TripRevisions = z.object({
  tripId: Id,
  sections: z.record(TripSection, z.number().int()),
});
export type TripRevisions = z.infer<typeof TripRevisions>;

export const syncRoutes = {
  /** Trip member. Sent with `Cache-Control: no-store`; has its own rate-limit bucket. */
  revisions: route({ method: "GET", path: "/sync/:tripId/rev", response: ok(TripRevisions) }),
};
