// controllers/Itinerary.controller.ts
//
// Every route runs behind requireTripMember, which resolves the trip from the itinerary day when the
// request names one, so `currentTrip(req)` is the verified trip.


import { itineraryRoutes } from "../contract/itinerary.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { type ActivityInput, addActivityToDay, groundActivityPlace } from "../lib/itinerary.ts";
import { refreshItineraryPlaces } from "../lib/placeFreshness.ts";
import { bumpRevisionFor, socketServer } from "../lib/revisions.ts";
import { currentUser } from "../middleware/auth.ts";
import { currentTrip } from "../middleware/membership.ts";
import Itinerary from "../models/Itinerary.model.ts";

const COMMENT_USER_FIELDS = "name imageUrl";

/** An empty string from a form counts as not sent. */
const given = <T>(value: T | "" | null | undefined): T | undefined =>
  value === "" || value === null || value === undefined ? undefined : value;

// POST /api/itinerary/addActivity
export const addActivity = handle(itineraryRoutes.addActivity, async ({ body }, req, res) => {
  const { trip } = currentTrip(req);
  const tripId = trip._id;

  // Clients may only create manual activities; "ai" and "template" are set by the server.
  const activity: ActivityInput = {
    title: body.title,
    time: given(body.time),
    location: given(body.location),
    type: given(body.type),
    notes: given(body.notes),
    attachment: given(body.attachment),
    estCost: body.estCost,
    durationMin: body.durationMin,
    clientRef: given(body.clientRef),
  };
  const place = await groundActivityPlace(body.place);
  if (place) activity.place = place;

  const { dayPlan, created } = await addActivityToDay({ tripId, date: body.date, section: body.section, activity });

  // A repeat of an already-created activity (same clientRef) changes nothing, so nothing is emitted.
  if (created) {
    socketServer(req)?.to(tripId.toString()).emit("activity_added", dayPlan);
    await bumpRevisionFor(req, tripId, "itinerary");
  }

  res.status(created ? 201 : 200);
  return {
    success: true as const,
    message: created ? "Activity added successfully" : "Activity was already added",
    data: wire(dayPlan),
  };
});

// POST /api/itinerary/activity/status
export const toggleActivityStatus = handle(itineraryRoutes.setActivityStatus, async ({ body }, req) => {
  const { itineraryId, activityId, isDone } = body;
  const tripId = currentTrip(req).trip._id.toString();

  // "Make it so", never "flip it" (design.md D-022). A flip replayed twice from an offline queue
  // undoes itself; an explicit value replayed any number of times lands on the same state.
  const updated = await Itinerary.findOneAndUpdate(
    { _id: itineraryId, "sections.activities._id": activityId },
    { $set: { "sections.$[].activities.$[act].isDone": isDone } },
    { arrayFilters: [{ "act._id": activityId }], new: true },
  ).populate("sections.activities.comments.user", COMMENT_USER_FIELDS);

  // Nothing changed when the activity isn't on that day: no event, no revision bump.
  if (updated) {
    socketServer(req)?.to(tripId).emit("activity_updated", updated);
    await bumpRevisionFor(req, tripId, "itinerary");
  }

  return success(updated ? wire(updated) : null);
});

// POST /api/itinerary/activity/comment
export const addActivityComment = handle(itineraryRoutes.addComment, async ({ body }, req) => {
  const { itineraryId, activityId, text } = body;

  const newComment = { user: currentUser(req)._id, text, createdAt: new Date() };

  const updated = await Itinerary.findOneAndUpdate(
    { _id: itineraryId, "sections.activities._id": activityId },
    { $push: { "sections.$[].activities.$[act].comments": newComment } },
    { arrayFilters: [{ "act._id": activityId }], new: true },
  ).populate("sections.activities.comments.user", COMMENT_USER_FIELDS);

  // A comment emits no socket event of its own, so the revision bump is the only thing that tells
  // a reconnecting client the itinerary moved (design.md D-010).
  if (updated) await bumpRevisionFor(req, currentTrip(req).trip._id, "itinerary");

  return success(updated ? wire(updated) : null);
});

// DELETE /api/itinerary/activity/:itineraryId/:activityId/:tripId
export const deleteActivity = handle(itineraryRoutes.deleteActivity, async ({ params }, req) => {
  const { itineraryId, activityId } = params;
  // The trip comes from the itinerary day (requireTripMember), not the URL's tripId segment.
  const { trip } = currentTrip(req);

  const result = await Itinerary.findOneAndUpdate(
    { _id: itineraryId },
    { $pull: { "sections.$[].activities": { _id: activityId } } },
    { new: true },
  ).populate("sections.activities.comments.user", COMMENT_USER_FIELDS);

  if (!result) throw new HttpError(404, "Itinerary day not found");

  socketServer(req)?.to(trip._id.toString()).emit("activity_deleted", { itineraryId, activityId });
  await bumpRevisionFor(req, trip._id, "itinerary");

  return success(wire(result));
});

// GET /api/itinerary/getTripItinerary/:tripId
export const getTripItinerary = handle(itineraryRoutes.tripItinerary, async (input, req) => {
  const { trip } = currentTrip(req);

  const itinerary = await Itinerary.find({ trip: trip._id })
    .sort({ date: 1 })
    .populate({ path: "sections.activities.comments.user", select: COMMENT_USER_FIELDS });

  const sectionTitles = new Set<string>();
  for (const day of itinerary) {
    for (const section of day.sections) {
      if (section.section) sectionTitles.add(section.section);
    }
  }

  // Places the 30-day sweep cut back to their ID are looked up again in the background; clients
  // refetch on the revision bump. It never throws and doesn't block this response.
  refreshItineraryPlaces({
    tripId: trip._id.toString(),
    days: itinerary,
    userId: currentUser(req)._id,
    io: socketServer(req),
  });

  return {
    success: true as const,
    count: itinerary.length,
    data: { itinerary: wire(itinerary), existingSections: [...sectionTitles] },
  };
});
