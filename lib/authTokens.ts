// lib/authTokens.ts
//
// Session tokens for email/password sign-in. A token is a signed JWT whose `sub` is the Mongo
// user id, so `protect` needs one HMAC check and one findById — no external auth service.
//
// There is no refresh token yet: a token simply lives JWT_EXPIRE (30 days by default) and the
// app signs in again after that.

import type { Request } from "express";
import jwt, { type SignOptions } from "jsonwebtoken";
import type { Types } from "mongoose";

import config from "../config/config.ts";

export const signToken = (user: { _id: Types.ObjectId }): string =>
  jwt.sign({ sub: user._id.toString() }, config.JWT_SECRET, {
    // An env string like "30d"; jsonwebtoken rejects a malformed one when signing.
    expiresIn: config.JWT_EXPIRE as SignOptions["expiresIn"],
  });

/** The bearer token on the request, or null. */
export const bearerToken = (req: Request): string | null => {
  const header = req.get("authorization") ?? "";
  const [scheme, token] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && token ? token : null;
};

/**
 * The user id a valid token names, or null for a missing, malformed or expired token. Never
 * throws: callers decide whether no user is a 401 (protect) or just "count by IP" (rate limiter).
 */
export const userIdFromRequest = (req: Request): string | null => {
  const token = bearerToken(req);
  if (!token) return null;
  try {
    const payload = jwt.verify(token, config.JWT_SECRET);
    return typeof payload === "object" && typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
};
