// lib/balances.ts
//
// What one user owes and is owed, across every trip they're in — for the Home dashboard's money
// strip and the Wallet (ai-plan §4, Phase 13).
//
// Same rules as GET /expenses/debts/:tripId: an unsettled split is a debt from its user to the
// expense's payer. Amounts are in the trip's budget currency, which is what every client shows —
// an expense's own `currency` field defaults to USD and has never been set by a client (route.md
// caution 3), so it can't be trusted.

import type { Types } from "mongoose";

import Expense from "../models/expense.model.ts";

const DUST = 0.005;

/** A person on a debt, populated with what the money screens show. */
export interface DebtPerson {
  _id: Types.ObjectId;
  name?: string | null;
  imageUrl?: string | null;
}

export interface UserDebt {
  /** `owed`: the counterpart owes the user. `owe`: the user owes the counterpart. */
  direction: "owed" | "owe";
  counterpart: DebtPerson;
  amount: number;
  title: string;
  expenseId: Types.ObjectId;
}

export interface TripBalance {
  tripId: string;
  currency: string;
  youAreOwed: number;
  youOwe: number;
  debts: UserDebt[];
}

export interface CurrencyTotal {
  currency: string;
  youAreOwed: number;
  youOwe: number;
}

/** The trip fields balancesFor reads. */
export interface BalanceTrip {
  _id: Types.ObjectId;
  budget?: { currency?: string | null } | null;
}

/**
 * @param userId the Mongo user id
 * @param trips  the user's trips
 * @returns per trip (keyed by trip id string) and per-currency totals, most at stake first
 */
export async function balancesFor(
  userId: Types.ObjectId,
  trips: readonly BalanceTrip[],
): Promise<{ byTrip: Map<string, TripBalance>; totals: CurrencyTotal[] }> {
  const me = String(userId);
  const tripById = new Map(trips.map((trip) => [String(trip._id), trip]));

  const expenses = await Expense.find({
    trip: { $in: trips.map((trip) => trip._id) },
    $or: [{ paidBy: userId }, { "splitDetails.user": userId }],
    "splitDetails.isSettled": false,
  })
    .select("trip title paidBy splitDetails expenseDate")
    .populate<{ paidBy: DebtPerson | null }>("paidBy", "name imageUrl")
    .populate<{ splitDetails: { user: DebtPerson | null; share: number; isSettled: boolean }[] }>(
      "splitDetails.user",
      "name imageUrl",
    )
    .sort({ expenseDate: -1 })
    .lean();

  const byTrip = new Map<string, TripBalance>();
  const entryFor = (tripId: string): TripBalance => {
    let entry = byTrip.get(tripId);
    if (!entry) {
      entry = {
        tripId,
        currency: tripById.get(tripId)?.budget?.currency ?? "INR",
        youAreOwed: 0,
        youOwe: 0,
        debts: [],
      };
      byTrip.set(tripId, entry);
    }
    return entry;
  };

  for (const expense of expenses) {
    const payer = expense.paidBy;
    if (!payer?._id) continue;
    const payerId = String(payer._id);
    const entry = entryFor(String(expense.trip));

    for (const split of expense.splitDetails ?? []) {
      if (split.isSettled || !split.user?._id || split.share <= DUST) continue;
      const debtorId = String(split.user._id);
      if (debtorId === payerId) continue;

      if (payerId === me) {
        entry.youAreOwed += split.share;
        entry.debts.push({ direction: "owed", counterpart: split.user, amount: split.share, title: expense.title, expenseId: expense._id });
      } else if (debtorId === me) {
        entry.youOwe += split.share;
        entry.debts.push({ direction: "owe", counterpart: payer, amount: split.share, title: expense.title, expenseId: expense._id });
      }
    }
  }

  const totals = new Map<string, CurrencyTotal>();
  for (const entry of byTrip.values()) {
    const total = totals.get(entry.currency) ?? { currency: entry.currency, youAreOwed: 0, youOwe: 0 };
    total.youAreOwed += entry.youAreOwed;
    total.youOwe += entry.youOwe;
    totals.set(entry.currency, total);
  }

  return { byTrip, totals: [...totals.values()].sort((a, b) => b.youAreOwed + b.youOwe - (a.youAreOwed + a.youOwe)) };
}

/** First names of the people in a list of debts, most money first: "Rahul and 2 others". */
export function namesOf(debts: readonly UserDebt[]): string[] {
  const byPerson = new Map<string, { name: string; amount: number }>();
  for (const debt of debts) {
    const id = String(debt.counterpart._id);
    const current = byPerson.get(id) ?? { name: debt.counterpart.name ?? "A member", amount: 0 };
    current.amount += debt.amount;
    byPerson.set(id, current);
  }
  return [...byPerson.values()]
    .sort((a, b) => b.amount - a.amount)
    .map((person) => person.name.split(" ")[0] ?? person.name);
}
