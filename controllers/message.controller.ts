// controllers/message.controller.ts — a trip's discussion thread.

import { discussionRoutes } from "../contract/discussion.ts";
import { handle, success, wire } from "../lib/http.ts";
import { createIdempotent, readClientRef } from "../lib/idempotency.ts";
import { bumpRevisionFor, socketServer } from "../lib/revisions.ts";
import { currentUser } from "../middleware/auth.ts";
import { currentTrip } from "../middleware/membership.ts";
import Message from "../models/message.model.ts";
import type { UserDocument } from "../models/user.model.ts";

/** What a message's `sender` is populated with. */
const SENDER_FIELDS = "name imageUrl";
type Sender = Pick<UserDocument, "_id" | "name" | "imageUrl">;

// requireTripMember has already resolved and verified the trip, so `currentTrip(req)` is
// authoritative and the body's own tripId is not consulted again.
export const sendMessage = handle(discussionRoutes.send, async ({ body }, req, res) => {
  const tripId = currentTrip(req).trip._id;

  const { document: message, created } = await createIdempotent(Message, {
    scope: { trip: tripId },
    clientRef: readClientRef(body),
    data: { trip: tripId, sender: currentUser(req)._id, text: body.text },
  });

  const populatedMessage = await message.populate<{ sender: Sender }>("sender", SENDER_FIELDS);

  // A replayed send changes nothing, so nobody is told about it a second time.
  if (created) {
    socketServer(req)?.to(tripId.toString()).emit("new_discussion_message", populatedMessage);
    await bumpRevisionFor(req, tripId, "discussion");
  }

  res.status(created ? 201 : 200);
  return success(wire(populatedMessage));
});

export const getTripMessages = handle(discussionRoutes.list, async (input, req) => {
  const messages = await Message.find({ trip: currentTrip(req).trip._id })
    .sort({ createdAt: 1 }) // Chronological order
    .populate<{ sender: Sender }>("sender", SENDER_FIELDS);

  return success(wire(messages));
});
