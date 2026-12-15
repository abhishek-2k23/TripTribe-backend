// controllers/user.controller.ts

import { userRoutes } from "../contract/users.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { currentUser } from "../middleware/auth.ts";
import User from "../models/user.model.ts";

// The user is created at sign-up (POST /auth/register), so sync only returns it. Kept because the
// web and mobile clients call it first thing after sign-in to load their profile.
export const syncUser = handle(userRoutes.sync, async (input, req) => success(wire(currentUser(req))));

export const getMe = handle(userRoutes.me, async (input, req) => success(wire(currentUser(req))));

export const updateProfile = handle(userRoutes.update, async ({ body }, req) => {
  const { name, imageUrl } = body;

  const user = await User.findByIdAndUpdate(currentUser(req)._id, { name, imageUrl }, { new: true });
  if (!user) throw new HttpError(401, "Unauthorized");

  return success(wire(user));
});
