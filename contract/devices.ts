// contract/devices.ts — push registration (one app installation on one device).

import { z } from "zod";

import { Acknowledged, Id, IsoDateTime, ok, route } from "./http.ts";

export const DevicePlatform = z.enum(["ios", "android", "web"]);
export type DevicePlatform = z.infer<typeof DevicePlatform>;

const tokenRequired = "A valid Expo push token is required";

export const RegisterDeviceBody = z.object({
  /** An Expo push token, `ExponentPushToken[…]`; anything else is a 400. */
  token: z.string({ error: tokenRequired }),
  platform: z.enum(DevicePlatform.options, { error: `platform must be one of ${DevicePlatform.options.join(", ")}` }),
  deviceName: z.string().optional(),
});
export type RegisterDeviceBody = z.input<typeof RegisterDeviceBody>;

export const Device = z.object({
  /** Or the token itself, to unregister. */
  _id: Id,
  user: Id,
  token: z.string(),
  platform: DevicePlatform,
  deviceName: z.string().nullish(),
  /** Updated on every register. */
  lastSeenAt: IsoDateTime,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Device = z.infer<typeof Device>;

export const deviceRoutes = {
  /** Upserts on the token, so calling it on every app start is cheap. */
  register: route({ method: "POST", path: "/devices/register", body: RegisterDeviceBody, response: ok(Device) }),
  /** On sign-out. `deviceId` is the id from register, or the push token. 404 if it isn't yours. */
  unregister: route({ method: "DELETE", path: "/devices/:deviceId", response: Acknowledged }),
};
