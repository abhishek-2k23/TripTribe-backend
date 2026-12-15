// What authentication and membership middleware attach to a request. Optional because they are
// only set on routes that run that middleware; handlers read them through `currentUser(req)` and
// `currentTrip(req)`, which fail loudly instead of trusting that the middleware ran.

import type { UserDocument } from "../models/user.model.ts";
import type { TripDocument, TripRole } from "../models/trip.model.ts";

declare global {
  namespace Express {
    interface Request {
      user?: UserDocument;
      trip?: TripDocument;
      tripRole?: TripRole;
    }
  }
}

export {};
