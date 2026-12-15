// contract/auth.ts — email/password sign-up and sign-in. Public routes.

import { z } from "zod";

import { ok, route } from "./http.ts";
import { User } from "./users.ts";

export const MIN_PASSWORD_LENGTH = 8;
/** bcrypt reads at most 72 bytes; a longer password would be silently truncated. */
const MAX_PASSWORD_BYTES = 72;

const email = z
  .string({ error: "Enter your email address." })
  .trim()
  .toLowerCase()
  .pipe(z.email("Enter a valid email address."));

export const RegisterBody = z.object({
  name: z.string({ error: "Name is required." }).trim().min(1, "Name is required."),
  email,
  password: z
    .string({ error: "Enter a password." })
    .min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`)
    .refine((value) => new TextEncoder().encode(value).length <= MAX_PASSWORD_BYTES, "Password is too long."),
});
export type RegisterBody = z.input<typeof RegisterBody>;

export const LoginBody = z.object({
  email: z.string({ error: "Enter your email and password." }).trim().toLowerCase().min(1, "Enter your email and password."),
  password: z.string({ error: "Enter your email and password." }).min(1, "Enter your email and password."),
});
export type LoginBody = z.input<typeof LoginBody>;

/** A session token (send as `Authorization: Bearer <token>`, valid 30 days) and the user. */
export const AuthSession = z.object({
  token: z.string(),
  user: User,
});
export type AuthSession = z.infer<typeof AuthSession>;

export const authRoutes = {
  /** 201 on success; 409 when the email already has an account. */
  register: route({ method: "POST", path: "/auth/register", body: RegisterBody, response: ok(AuthSession) }),
  /** 401 "Incorrect email or password." for an unknown email and a wrong password alike. */
  login: route({ method: "POST", path: "/auth/login", body: LoginBody, response: ok(AuthSession) }),
};
