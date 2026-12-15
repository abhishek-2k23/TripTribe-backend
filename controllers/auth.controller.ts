// controllers/auth.controller.ts
//
// Email/password sign-up and sign-in. Email verification is not implemented yet: an account is
// usable as soon as it is created. Input rules (email format, password length) live in the
// contract's RegisterBody / LoginBody, which `handle` applies before these run.

import bcrypt from "bcryptjs";
import mongoose from "mongoose";

import config from "../config/config.ts";
import { authRoutes } from "../contract/auth.ts";
import { signToken } from "../lib/authTokens.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import User, { type UserDocument } from "../models/user.model.ts";

const EMAIL_TAKEN = "An account with this email already exists. Sign in instead.";

// Compared against when the email is unknown, so a miss takes as long as a wrong password and
// response time doesn't reveal which emails have accounts.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", config.BCRYPT_ROUNDS);

const session = (user: UserDocument) => success({ token: signToken(user), user: wire(user) });

// POST /api/auth/register
export const register = handle(authRoutes.register, async ({ body }, req, res) => {
  const { name, email, password } = body;

  if (await User.exists({ email })) throw new HttpError(409, EMAIL_TAKEN);

  const passwordHash = await bcrypt.hash(password, config.BCRYPT_ROUNDS);
  let user: UserDocument;
  try {
    user = await User.create({ email, name, passwordHash });
  } catch (error) {
    // Two sign-ups racing past the exists() check: the unique email index catches the second.
    if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000 && error.keyPattern?.email) {
      throw new HttpError(409, EMAIL_TAKEN);
    }
    throw error;
  }

  res.status(201);
  return session(user);
});

// POST /api/auth/login
export const login = handle(authRoutes.login, async ({ body }) => {
  const { email, password } = body;

  const user = await User.findOne({ email, isActive: true }).select("+passwordHash");
  const matches = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);

  if (!user || !user.passwordHash || !matches) throw new HttpError(401, "Incorrect email or password.");

  return session(user);
});
