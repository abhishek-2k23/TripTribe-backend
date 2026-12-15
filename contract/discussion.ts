// contract/discussion.ts — a trip's group chat. Members only.
//
// A sent message is also emitted to the trip's socket.io room as `new_discussion_message`, with the
// same `Message` as its payload.

import { z } from "zod";

import { Id, IsoDateTime, ok, ref, route } from "./http.ts";
import { UserSummary } from "./users.ts";

export const Message = z.object({
  _id: Id,
  trip: Id,
  /** Populated with `name` and `imageUrl`. */
  sender: ref(UserSummary),
  text: z.string(),
  /** The idempotency key it was sent with, when the sender gave one. */
  clientRef: z.string().nullish(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime.nullish(),
});
export type Message = z.infer<typeof Message>;

export const SendMessageBody = z.object({
  tripId: z.string({ error: "tripId is required" }),
  /** Trimmed. */
  text: z.string({ error: "Message can't be empty." }).trim().min(1, "Message can't be empty."),
  /** Idempotency key; a replay answers 200 with the message that exists. Anything but a string is ignored. */
  clientRef: z.string().optional().catch(undefined),
});
export type SendMessageBody = z.input<typeof SendMessageBody>;

export const discussionRoutes = {
  /** The whole thread, oldest first. There is no pagination. */
  list: route({ method: "GET", path: "/discussion/:tripId", response: ok(z.array(Message)) }),
  /** 201, or 200 when `clientRef` was already sent (and no second socket event goes out). */
  send: route({ method: "POST", path: "/discussion/send", body: SendMessageBody, response: ok(Message) }),
};
