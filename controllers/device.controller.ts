// controllers/device.controller.ts
//
// Push registration (design.md D-010). Devices are addressed by their Expo push token.

import { Expo } from "expo-server-sdk";
import mongoose from "mongoose";

import { deviceRoutes } from "../contract/devices.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { currentUser } from "../middleware/auth.ts";
import Device from "../models/device.model.ts";

/**
 * POST /api/devices/register
 *
 * Upserts on the token, not on the user: the same phone signed into a second account must move to
 * that account rather than keep receiving the first one's trips. Expo reissues a token on
 * reinstall, so this runs on every app start and is deliberately cheap to repeat.
 */
export const registerDevice = handle(deviceRoutes.register, async ({ body }, req) => {
  const { token, platform, deviceName } = body;
  if (!Expo.isExpoPushToken(token)) throw new HttpError(400, "A valid Expo push token is required");

  const device = await Device.findOneAndUpdate(
    { token },
    { user: currentUser(req)._id, token, platform, deviceName, lastSeenAt: new Date() },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  return success(wire(device));
});

/**
 * DELETE /api/devices/:deviceId
 *
 * Called on sign-out. `deviceId` is the id returned by register; the push token is accepted too,
 * since that is what a client is most likely to still have.
 */
export const unregisterDevice = handle(deviceRoutes.unregister, async ({ params }, req) => {
  const { deviceId } = params;

  const query = mongoose.isValidObjectId(deviceId) ? { _id: deviceId } : { token: deviceId };
  const device = await Device.findOneAndDelete({ ...query, user: currentUser(req)._id });
  if (!device) throw new HttpError(404, "Device not found");

  return { success: true as const, message: "Device unregistered" };
});
