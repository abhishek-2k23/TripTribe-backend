// models/creditAccount.model.ts

import mongoose, { type HydratedDocument, type InferSchemaType } from "mongoose";

/**
 * One document per user — and one per trip with a credit pool — bumped inside every credit
 * reservation, grant and pool transfer transaction.
 *
 * Two simultaneous reservations would otherwise both read the same balance and both succeed
 * (MongoDB snapshot isolation doesn't prevent that write skew). Writing this document in the same
 * transaction makes them conflict, so one retries and re-reads the balance.
 */
const creditAccountSchema = new mongoose.Schema(
  {
    // The user's or the trip's id.
    _id: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    version: { type: Number, default: 0 },
  },
  { timestamps: false, versionKey: false },
);

export type CreditAccountFields = InferSchemaType<typeof creditAccountSchema>;
export type CreditAccountDocument = HydratedDocument<CreditAccountFields>;

const CreditAccount = mongoose.model("CreditAccount", creditAccountSchema);
export default CreditAccount;
