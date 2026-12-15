// models/user.model.ts

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

const userSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true
    },
    // bcrypt hash. Never selected by default, and stripped from JSON below, so it can't leak
    // through a response that returns a user.
    passwordHash: {
      type: String,
      select: false
    },
    name: {
      type: String
    },
    imageUrl: {
      type: String
    },

    // false once the account is deleted; such a user can't sign in or use a token.
    isActive: {
      type: Boolean,
      default: true
    }
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret: { passwordHash?: string | null }) => {
        delete ret.passwordHash;
        return ret;
      }
    }
  }
);

export type UserFields = InferSchemaType<typeof userSchema>;
export type UserDocument = HydratedDocument<UserFields>;

const User = mongoose.model("User", userSchema);
export default User;
