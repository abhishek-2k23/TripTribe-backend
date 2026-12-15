// controllers/home.controller.ts
//
// The two cross-trip screens: Home (GET /api/home) and Wallet (GET /api/wallet). Both aggregate
// across every trip the user belongs to, which is why they're single endpoints rather than a
// fan-out of per-trip calls from the client (ai-plan §4, Phase 13).

import { homeRoutes } from "../contract/home.ts";
import { balancesFor } from "../lib/balances.ts";
import { getBalance } from "../lib/credits.ts";
import { buildHome, type HomeData } from "../lib/home.ts";
import { handle, success, wire } from "../lib/http.ts";
import { dayId } from "../lib/itinerary.ts";
import { createTtlCache } from "../lib/ttlCache.ts";
import { currentUser } from "../middleware/auth.ts";
import Expense from "../models/expense.model.ts";
import Trip from "../models/trip.model.ts";

// Per user, a minute: the dashboard is opened far more often than anything on it changes, and a
// fresh write shows up there within the minute either way. `?fresh=1` (pull to refresh) skips it.
const homeCache = createTtlCache<HomeData>({ ttlMs: 60 * 1000, maxEntries: 2000 });

// GET /api/home
export const getHome = handle(homeRoutes.home, async ({ query }, req, res) => {
  const user = currentUser(req);
  const key = String(user._id);
  let data = query.fresh ? undefined : homeCache.get(key);
  if (!data) {
    data = await buildHome(user);
    homeCache.set(key, data);
  }
  res.set("Cache-Control", "private, max-age=60");
  return success(wire(data));
});

// GET /api/wallet
export const getWallet = handle(homeRoutes.wallet, async (input, req) => {
  const userId = currentUser(req)._id;
  const trips = await Trip.find({ "members.user": userId })
    .select("name location image theme startDate endDate budget members.user members.role")
    .sort({ startDate: -1 })
    .lean();

  const [balances, spentRows, credits] = await Promise.all([
    balancesFor(userId, trips),
    Expense.aggregate<{ _id: unknown; spent: number }>([
      { $match: { trip: { $in: trips.map((trip) => trip._id) } } },
      { $group: { _id: "$trip", spent: { $sum: "$amount" } } },
    ]),
    getBalance(userId),
  ]);
  const spentByTrip = new Map(spentRows.map((row) => [String(row._id), row.spent]));
  const today: string = dayId(new Date());

  const tripEntries = trips.map((trip) => {
    const id = String(trip._id);
    const balance = balances.byTrip.get(id);
    const total = trip.budget?.total ?? 0;
    const spent = spentByTrip.get(id) ?? 0;
    const role = trip.members.find((m) => String(m.user) === String(userId))?.role ?? "viewer";
    const ended: boolean = dayId(trip.endDate) < today;
    const started: boolean = dayId(trip.startDate) <= today;
    return {
      trip: {
        _id: trip._id,
        name: trip.name,
        location: trip.location,
        image: trip.image?.url ? trip.image : undefined,
        theme: trip.theme ?? null,
        startDate: trip.startDate,
        endDate: trip.endDate,
        status: ended ? ("past" as const) : started ? ("ongoing" as const) : ("upcoming" as const),
        role,
      },
      currency: trip.budget?.currency ?? "INR",
      youAreOwed: balance?.youAreOwed ?? 0,
      youOwe: balance?.youOwe ?? 0,
      debts: balance?.debts ?? [],
      budget: {
        total,
        spent,
        remaining: Math.max(0, total - spent),
        utilization: total > 0 ? (spent / total) * 100 : 0,
      },
    };
  });

  return success(wire({ totals: balances.totals, trips: tripEntries, credits }));
});
