// middleware/auth.ts

import type { Request, RequestHandler } from "express";

import { userIdFromRequest } from "../lib/authTokens.ts";
import { HttpError } from "../lib/http.ts";
import User, { type UserDocument } from "../models/user.model.ts";

/**
 * A valid session token for an active user. Sets `req.user`.
 *
 * A missing, expired or forged token and a deleted account all answer 401, which the app reads as
 * "sign in again".
 */
export const protect: RequestHandler = async (req, res, next) => {
  try {
    const userId = userIdFromRequest(req);
    if (!userId) throw new HttpError(401, "Unauthorized");

    const user = await User.findById(userId);
    if (!user || !user.isActive) throw new HttpError(401, "Unauthorized");

    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
};

/** The signed-in user on a route behind `protect`. */
export function currentUser(req: Request): UserDocument {
  if (!req.user) throw new Error(`${req.method} ${req.path} reads the user but isn't behind protect`);
  return req.user;
}
