// models/device.model.ts
//
// A push target: one installation of the app on one device (design.md D-010).
//
// Keyed on the Expo push token rather than a client-generated id, because that is the thing Expo
// actually addresses and the thing that goes stale. A reinstall issues a new token; the old one
// starts returning DeviceNotRegistered and is pruned by lib/push.ts.

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

const deviceSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    // Expo push token, e.g. ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx].
    token: {
      type: String,
      required: true,
      unique: true,
    },
    platform: {
      type: String,
      enum: ["ios", "android", "web"],
      required: true,
    },
    // Reassigned when the same device is handed to another account, so a signed-out user stops
    // receiving another person's trip updates.
    deviceName: String,
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);


export type DeviceFields = InferSchemaType<typeof deviceSchema>;
export type DeviceDocument = HydratedDocument<DeviceFields>;

const Device = mongoose.model("Device", deviceSchema);
export default Device;
