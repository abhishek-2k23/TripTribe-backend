// contract/itinerary.ts — one document per trip per day → sections → activities → comments.

import { z } from "zod";

import { Id, IsoDateTime, ok, ref, route } from "./http.ts";
import { ActivityPlace } from "./places.ts";
import { UserSummary } from "./users.ts";

export const ACTIVITY_TYPES = ["Flight", "Hotel", "Food", "Sightseeing", "Activity", "Shopping", "Transport", "Other"] as const;
export const ActivityType = z.enum(ACTIVITY_TYPES);
export type ActivityType = z.infer<typeof ActivityType>;

export const ActivitySource = z.enum(["manual", "ai", "template"]);
export type ActivitySource = z.infer<typeof ActivitySource>;

export const ActivityComment = z.object({
  _id: Id,
  user: ref(UserSummary).nullish(),
  text: z.string().nullish(),
  createdAt: IsoDateTime,
});
export type ActivityComment = z.infer<typeof ActivityComment>;

export const Activity = z.object({
  _id: Id,
  title: z.string(),
  /** Convention `HH:mm`; not validated on the server. */
  time: z.string().nullish(),
  location: z.string().nullish(),
  type: ActivityType,
  notes: z.string().nullish(),
  attachment: z.string().nullish(),
  isDone: z.boolean(),
  place: ActivityPlace.nullish(),
  /** Per person, in the trip currency. */
  estCost: z.number().nullish(),
  durationMin: z.number().nullish(),
  source: ActivitySource.nullish(),
  /** Idempotency key it was created with; a replayed create returns this activity. */
  clientRef: z.string().nullish(),
  comments: z.array(ActivityComment),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Activity = z.infer<typeof Activity>;

export const ItinerarySection = z.object({
  _id: Id,
  section: z.string(),
  activities: z.array(Activity),
});
export type ItinerarySection = z.infer<typeof ItinerarySection>;

/** One day of a trip. `date` is the day key: midnight UTC of that day. */
export const ItineraryDay = z.object({
  _id: Id,
  trip: Id,
  date: IsoDateTime,
  sections: z.array(ItinerarySection),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ItineraryDay = z.infer<typeof ItineraryDay>;

/* ------------------------------------------------------------------ *
 * Requests
 * ------------------------------------------------------------------ */

const OBJECT_ID = /^[a-f\d]{24}$/i;

/** An id field with messages that name it: "activityId is required." / "Invalid activityId." */
const idField = (name: string) =>
  z.string({ error: `${name} is required.` }).regex(OBJECT_ID, `Invalid ${name}.`);

/** Optional free text; an empty string counts as not sent. */
const optionalText = z.string().nullish();

/** Optional number; a numeric string is accepted, an empty string counts as not sent. */
const optionalNumber = (name: string) =>
  z.preprocess(
    (value) => (value === "" || value === null ? undefined : value),
    z.coerce.number({ error: `${name} must be a number.` }).finite(`${name} must be a number.`).optional(),
  );

export const AddActivityBody = z.object({
  /** The trip the day belongs to (checked for membership). */
  tripId: idField("tripId"),
  /** Matched exactly against the day's section names to decide reuse vs. create. */
  section: z.string({ error: "section, date and title are required" }).min(1, "section, date and title are required"),
  /**
   * The day: any date-time or `YYYY-MM-DD`. Normalized to the nearest UTC midnight, and an existing
   * day anywhere in the 24 hours around that key is reused, so local-midnight keys keep working.
   */
  date: z
    .union([z.string(), z.number()], { error: "section, date and title are required" })
    .refine((value) => value !== "" && !Number.isNaN(new Date(value).getTime()), "date is not a valid date."),
  title: z.string({ error: "section, date and title are required" }).min(1, "section, date and title are required"),
  time: optionalText,
  location: optionalText,
  type: z.union([ActivityType, z.literal("")], { error: `type must be one of: ${ACTIVITY_TYPES.join(", ")}` }).nullish(),
  notes: optionalText,
  attachment: optionalText,
  /**
   * A picked place. The server swaps in its own cached copy of the details; a place it can't use
   * (no coordinates, malformed) is dropped and `location` still carries the text.
   */
  place: ActivityPlace.nullish().catch(undefined),
  estCost: optionalNumber("estCost"),
  durationMin: optionalNumber("durationMin"),
  /** Idempotency key minted when the user acted; a replay returns the existing day with 200. */
  clientRef: optionalText,
});
export type AddActivityBody = z.input<typeof AddActivityBody>;

export const SetActivityStatusBody = z.object({
  itineraryId: idField("itineraryId"),
  activityId: idField("activityId"),
  /** The target state, not a flip: a replayed request lands on the same value. */
  isDone: z.boolean({ error: "isDone must be true or false" }),
  /** Accepted for older clients and ignored: the trip is read from the itinerary day. */
  tripId: z.string().optional(),
});
export type SetActivityStatusBody = z.input<typeof SetActivityStatusBody>;

export const AddCommentBody = z.object({
  itineraryId: idField("itineraryId"),
  activityId: idField("activityId"),
  text: z.string({ error: "Comment text is required." }).trim().min(1, "Comment text is required."),
});
export type AddCommentBody = z.input<typeof AddCommentBody>;

export const DeleteActivityParams = z.object({
  itineraryId: idField("itineraryId"),
  activityId: idField("activityId"),
  /** Kept in the path for older clients; the trip is read from the itinerary day. */
  tripId: idField("tripId"),
});

/* ------------------------------------------------------------------ *
 * Responses
 * ------------------------------------------------------------------ */

/** `GET /itinerary/getTripItinerary/:tripId` payload (inside the envelope). */
export const TripItinerary = z.object({
  /** Every day of the trip that has activities, by date ascending. */
  itinerary: z.array(ItineraryDay),
  /** Distinct section names across the trip, for the section picker. */
  existingSections: z.array(z.string()),
});
export type TripItinerary = z.infer<typeof TripItinerary>;

export const itineraryRoutes = {
  /**
   * Creates the day and/or section as needed, adds the activity, emits `activity_added`.
   * 201 "Activity added successfully"; 200 "Activity was already added" when `clientRef` was seen.
   */
  addActivity: route({
    method: "POST",
    path: "/itinerary/addActivity",
    body: AddActivityBody,
    response: z.object({ success: z.literal(true), message: z.string(), data: ItineraryDay }),
  }),
  /** Comment authors are populated with `name` and `imageUrl`. */
  tripItinerary: route({
    method: "GET",
    path: "/itinerary/getTripItinerary/:tripId",
    response: z.object({ success: z.literal(true), count: z.number().int(), data: TripItinerary }),
  }),
  /** Emits `activity_updated`. `data` is null when the activity isn't on that day. */
  setActivityStatus: route({
    method: "POST",
    path: "/itinerary/activity/status",
    body: SetActivityStatusBody,
    response: ok(ItineraryDay.nullable()),
  }),
  /** `data` is null when the activity isn't on that day. */
  addComment: route({
    method: "POST",
    path: "/itinerary/activity/comment",
    body: AddCommentBody,
    response: ok(ItineraryDay.nullable()),
  }),
  /** Emits `activity_deleted` with `{ itineraryId, activityId }`. */
  deleteActivity: route({
    method: "DELETE",
    path: "/itinerary/activity/:itineraryId/:activityId/:tripId",
    params: DeleteActivityParams,
    response: ok(ItineraryDay),
  }),
};
