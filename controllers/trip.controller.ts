// controllers/trip.controller.ts — trips and membership (routes/trip.routes.ts).

import { tripRoutes } from "../contract/trips.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { bumpRevisionFor, socketServer } from "../lib/revisions.ts";
import { ensureTripPlace } from "../lib/tripPlace.ts";
import { currentUser } from "../middleware/auth.ts";
import { currentTrip, findMember } from "../middleware/membership.ts";
import Trip, { type TripFields, type TripRole } from "../models/trip.model.ts";

/** Who a member is, wherever a trip's people are populated. */
const PERSON_FIELDS = "name email imageUrl";
const POPULATE_PEOPLE = [
  { path: "createdBy", select: PERSON_FIELDS },
  { path: "members.user", select: PERSON_FIELDS },
];

// POST /api/trips/create
export const createTrip = handle(tripRoutes.create, async ({ body }, req, res) => {
  const user = currentUser(req);
  const { name, location, description, image, startDate, endDate } = body;

  const trip = await Trip.create({
    name,
    location,
    description,
    image,
    startDate,
    endDate,
    createdBy: user._id,
    members: [{ user: user._id, role: "owner" }],
  });
  await trip.populate(POPULATE_PEOPLE);

  // Resolve the destination in the background; clients pick it up from the trip revision bump.
  void ensureTripPlace(trip, { io: socketServer(req) });

  res.status(201);
  return success(wire(trip));
});

// POST /api/trips/join
export const joinTrip = handle(tripRoutes.join, async ({ body }, req) => {
  const user = currentUser(req);

  const trip = await Trip.findOne({ inviteCode: body.inviteCode });
  if (!trip) throw new HttpError(404, "Invalid invite code");

  // Prevent duplicate join
  if (findMember(trip, user._id)) throw new HttpError(400, "Already joined this trip");

  trip.members.push({ user: user._id, role: "viewer" });
  await trip.save();
  const populatedTrip = await trip.populate(POPULATE_PEOPLE);

  socketServer(req)?.to(trip._id.toString()).emit("member_joined", { populatedTrip, name: user.name });
  await bumpRevisionFor(req, trip._id, "members");

  return success(wire(populatedTrip));
});

/**
 * A partial update: only the fields actually present in the body are written (ai-plan §5.4).
 *
 * It used to be a full replace, which had two failure modes. `coverImage.url` threw whenever the
 * body omitted the image, so a rename request 500'd. And the AI flow writes `place` and `theme`
 * without re-sending the members array — under a full replace, a background job racing someone's
 * role change silently reverted it.
 */
// PUT /api/trips/:tripId
export const updateTrip = handle(tripRoutes.update, async ({ body }, req) => {
  // requireTripMember has already loaded and authorised the trip.
  const { trip } = currentTrip(req);
  const { tripName, name, startDate, endDate, members, coverImage, description, place, theme } = body;

  const update: Partial<Pick<TripFields, "name" | "description" | "startDate" | "endDate" | "place" | "theme">> & {
    members?: { user: string; role: TripRole }[];
    "image.url"?: string | null;
    "image.public_id"?: string | null;
  } = {};

  const nextName = tripName ?? name;
  if (nextName !== undefined) update.name = nextName;
  if (description !== undefined) update.description = description;
  // The web sends `null` for a date it hasn't loaded; that used to store 1 Jan 1970.
  if (startDate) update.startDate = startDate;
  if (endDate) update.endDate = endDate;
  if (place !== undefined) update.place = place && { ...place, types: place.types ?? [] };
  if (theme !== undefined) update.theme = theme;

  // Only touch the members array when the caller actually sent one.
  if (members && members.length > 0) {
    update.members = members;
  }

  if (coverImage?.url !== undefined) update["image.url"] = coverImage.url;
  if (coverImage?.public_id !== undefined) update["image.public_id"] = coverImage.public_id;

  const start = update.startDate ?? trip.startDate;
  const end = update.endDate ?? trip.endDate;
  if (end < start) throw new HttpError(400, "End date cannot be before start date");

  if (Object.keys(update).length === 0) throw new HttpError(400, "Nothing to update");

  const updatedTrip = await Trip.findByIdAndUpdate(
    trip._id,
    { $set: update },
    { new: true, runValidators: true }
  ).populate("members.user", PERSON_FIELDS);
  if (!updatedTrip) throw new HttpError(404, "Trip not found");

  await bumpRevisionFor(req, trip._id, "trip");
  if (update.members) await bumpRevisionFor(req, trip._id, "members");

  return { ...success(wire(updatedTrip)), message: "Trip updated successfully" };
});

// PATCH /api/trips/:tripId/role
export const updateMemberRole = handle(tripRoutes.setRole, async ({ body }, req) => {
  const { trip } = currentTrip(req);
  const { userId, role } = body;

  const member = findMember(trip, userId);
  if (!member) throw new HttpError(404, "Member not found");

  member.role = role;
  await trip.save();
  await bumpRevisionFor(req, trip._id, "members");

  return success(wire(trip));
});

// GET /api/trips/my-trips
export const getMyTrips = handle(tripRoutes.myTrips, async (input, req) => {
  const trips = await Trip.find({ "members.user": currentUser(req)._id })
    .populate(POPULATE_PEOPLE)
    .sort({ createdAt: -1 });

  return { ...success(wire(trips)), count: trips.length };
});

// GET /api/trips/:tripId
export const getSingleTrip = handle(tripRoutes.get, async (input, req) => {
  // requireTripMember has loaded the trip and checked membership.
  const { trip } = currentTrip(req);
  await trip.populate(POPULATE_PEOPLE);

  // Trips from before places existed get one lazily (ai-plan §3.1). Not awaited: the trip opens
  // now, and the "trip" revision bump tells clients to refetch once the place and theme land.
  void ensureTripPlace(trip, { io: socketServer(req) });

  return success(wire(trip));
});

// PATCH /api/trips/:tripId/budget
export const updateTripBudget = handle(tripRoutes.setBudget, async ({ body }, req) => {
  const { trip } = currentTrip(req);
  const { total, categories } = body;

  // Only what was sent is written: `categories` replaces the whole map, `total` just the total.
  const update: { "budget.total"?: number; "budget.categories"?: typeof categories } = {};
  if (total !== undefined) update["budget.total"] = total;
  if (categories !== undefined) update["budget.categories"] = categories;

  const updatedTrip = await Trip.findByIdAndUpdate(trip._id, { $set: update }, { new: true, runValidators: true });
  if (!updatedTrip) throw new HttpError(404, "Trip not found");

  await bumpRevisionFor(req, updatedTrip._id, "budget");

  return { ...success(wire(updatedTrip.budget)), message: "Budget updated successfully" };
});
