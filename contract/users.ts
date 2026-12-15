// contract/users.ts — the signed-in user: profile, export, deletion.

import { z } from "zod";

import { Id, IsoDateTime, ok, route } from "./http.ts";

/** A person as other members see them, wherever a reference to a user is populated. */
export const UserSummary = z.object({
  _id: Id,
  name: z.string().nullish(),
  email: z.string().nullish(),
  imageUrl: z.string().nullish(),
});
export type UserSummary = z.infer<typeof UserSummary>;

/** The signed-in user's own record. */
export const User = z.object({
  _id: Id,
  email: z.string(),
  name: z.string().nullish(),
  imageUrl: z.string().nullish(),
  /** false once the account is deleted. */
  isActive: z.boolean(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type User = z.infer<typeof User>;

export const UpdateProfileBody = z.object({
  name: z.string().trim().min(1, "Name can't be empty.").optional(),
  /** An empty string clears the photo. */
  imageUrl: z.string().optional(),
});
export type UpdateProfileBody = z.input<typeof UpdateProfileBody>;

const NamedTrip = z.object({ _id: Id, name: z.string() });

/** What `DELETE /users/me` did. */
export const AccountDeletionSummary = z.object({
  tripsDeleted: z.array(NamedTrip),
  /** `newOwner` is the Mongo id of the member who now owns the trip. */
  ownershipTransferred: z.array(NamedTrip.extend({ newOwner: Id })),
  tripsLeft: z.array(NamedTrip),
  messagesDeleted: z.number().int(),
  filesDeleted: z.number().int(),
  expensesKept: z.number().int(),
  /** Cloudinary cleanup is best effort. */
  assetsDestroyed: z.number().int(),
  aiConversationsDeleted: z.number().int(),
  signInAccountDeleted: z.boolean(),
});
export type AccountDeletionSummary = z.infer<typeof AccountDeletionSummary>;

/**
 * `GET /users/me/export` — everything stored about the user, shared as a JSON file and never
 * rendered by the apps, so only its top level is fixed.
 */
export const AccountExport = z.looseObject({
  exportedAt: IsoDateTime,
  profile: z.unknown(),
});
export type AccountExport = z.infer<typeof AccountExport>;

export const userRoutes = {
  /** The signed-in user; clients call it after sign-in and on launch. */
  sync: route({ method: "POST", path: "/users/sync", response: ok(User) }),
  me: route({ method: "GET", path: "/users/me", response: ok(User) }),
  update: route({ method: "PUT", path: "/users/update", body: UpdateProfileBody, response: ok(User) }),
  deleteMe: route({
    method: "DELETE",
    path: "/users/me",
    response: z.object({
      success: z.literal(true),
      message: z.string(),
      data: AccountDeletionSummary,
    }),
  }),
  exportMe: route({ method: "GET", path: "/users/me/export", response: ok(AccountExport) }),
};
