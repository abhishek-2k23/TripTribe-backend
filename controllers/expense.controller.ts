// controllers/expense.controller.ts
//
// Membership and role are checked by requireTripMember before the trip routes run, so
// `currentTrip(req)` is the verified trip. The body's own trip id (`selectedTripId`) is ignored:
// pairing someone else's trip id with a trip you belong to must not write across the boundary.

import mongoose, { type Types } from "mongoose";
import type { Server } from "socket.io";

import { BUDGET_CATEGORIES } from "../contract/trips.ts";
import { expenseRoutes } from "../contract/expenses.ts";
import { HttpError, handle, success, wire } from "../lib/http.ts";
import { createIdempotent, readClientRef } from "../lib/idempotency.ts";
import { bumpRevisionFor } from "../lib/revisions.ts";
import { currentUser } from "../middleware/auth.ts";
import { currentTrip, findMember } from "../middleware/membership.ts";
import Expense from "../models/expense.model.ts";

/** A person as the expense routes populate them. */
interface Person {
  _id: Types.ObjectId;
  name?: string | null;
  email?: string | null;
  imageUrl?: string | null;
}

// POST /api/expenses/add/:tripId — owner or editor.
export const addExpense = handle(expenseRoutes.add, async ({ body }, req, res) => {
  const { title, description, amount, category, splitType, participants = [] } = body;

  const recorder = currentUser(req)._id;
  const { trip } = currentTrip(req);
  const tripId = trip._id;

  // An empty or missing `paidBy` means the person recording it paid.
  const payer = body.paidBy || recorder.toString();

  // Ensure payer is included in participants
  const uniqueParticipants = [...new Set([...participants, payer])];

  // Everyone on the expense must be in the trip: a stranger's id would put a debt on someone
  // who can't see it or settle it.
  if (uniqueParticipants.some((id) => !findMember(trip, id))) {
    throw new HttpError(400, "Everyone on an expense must be a member of this trip.");
  }

  // `equally` and `selected` both split evenly across the participants, payer included; the payer
  // owes nothing to themselves. `none` (the default) records no debts.
  let splitDetails: { user: string; share: number }[] = [];
  if ((splitType === "equally" || splitType === "selected") && uniqueParticipants.length > 1) {
    const share = amount / uniqueParticipants.length;
    splitDetails = uniqueParticipants.filter((id) => id !== payer).map((id) => ({ user: id, share }));
  }

  // A replayed offline write carrying the same clientRef returns the original (D-021).
  const { document: expense, created } = await createIdempotent(Expense, {
    scope: { trip: tripId },
    clientRef: readClientRef(body),
    data: {
      trip: tripId,
      title,
      description,
      amount,
      category,
      paidBy: payer,
      recordedBy: recorder,
      splitType,
      participants: uniqueParticipants,
      splitDetails,
    },
  });

  const populated = await expense.populate<{ paidBy: Person; participants: Person[] }>([
    { path: "paidBy", select: "name imageUrl" },
    { path: "participants", select: "name imageUrl" },
  ]);

  if (created) {
    // socket.io server, set on the app at startup (index.ts).
    const io: Server | undefined = req.app.get("socketio");
    io?.to(tripId.toString()).emit("expense_added", populated);
    // The budget dashboard reads the same expenses, so both sections moved.
    await bumpRevisionFor(req, tripId, "expenses");
    await bumpRevisionFor(req, tripId, "budget");
  }

  res.status(created ? 201 : 200);
  return success(wire(populated));
});

// GET /api/expenses/debts/:tripId and GET /api/expenses/trip/:tripId/debts — any member.
const tripDebts = async (tripId: Types.ObjectId, userId: Types.ObjectId) => {
  const expenses = await Expense.find({ trip: tripId })
    .populate<{ paidBy: Person | null }>("paidBy", "name email imageUrl")
    .populate<{ splitDetails: { user: Person | null; share: number; isSettled: boolean }[] }>(
      "splitDetails.user",
      "name email imageUrl",
    );

  const balances = new Map<string, number>();
  const users = new Map<string, Person>();
  const debts: { from: Person; to: Person; amount: number; title: string; recordedBy: Types.ObjectId; expenseId: Types.ObjectId }[] = [];

  for (const expense of expenses) {
    const payer = expense.paidBy;
    // A reference to a user document that no longer exists: nobody to owe.
    if (!payer) continue;
    const payerId = payer._id.toString();
    users.set(payerId, payer);

    for (const split of expense.splitDetails) {
      if (split.isSettled || !split.user) continue;

      const debtor = split.user;
      const debtorId = debtor._id.toString();
      users.set(debtorId, debtor);

      const amount = split.share;
      balances.set(debtorId, (balances.get(debtorId) ?? 0) - amount);
      balances.set(payerId, (balances.get(payerId) ?? 0) + amount);

      debts.push({
        from: debtor,
        to: payer,
        amount,
        title: expense.title,
        recordedBy: expense.recordedBy,
        expenseId: expense._id,
      });
    }
  }

  const travelerBalances = [...balances].flatMap(([id, balance]) => {
    const user = users.get(id);
    return user ? [{ user, balance }] : [];
  });

  const totalDebt = debts.reduce((acc, curr) => acc + curr.amount, 0);

  return {
    totalDebt,
    yourBalance: balances.get(userId.toString()) ?? 0,
    debts: debts.filter((d) => d.amount !== 0),
    travelerBalances,
  };
};

export const getTripDebts = handle(expenseRoutes.debts, async (input, req) =>
  success(wire(await tripDebts(currentTrip(req).trip._id, currentUser(req)._id))),
);

export const getTripDebtsByTrip = handle(expenseRoutes.tripDebts, async (input, req) =>
  success(wire(await tripDebts(currentTrip(req).trip._id, currentUser(req)._id))),
);

/**
 * POST /api/expenses/settle — no trip in the body: the trip is the expense's.
 *
 * Marking a debt paid is the creditor's call: they are the one who knows the money arrived. Before
 * this check any signed-in user could clear anyone's debt on any trip (design.md D-012).
 */
export const settleDebt = handle(expenseRoutes.settle, async ({ body }, req) => {
  const { expenseId, userId } = body;

  const expense = await Expense.findById(expenseId);
  if (!expense) throw new HttpError(404, "Expense not found");

  if (expense.paidBy.toString() !== currentUser(req)._id.toString()) {
    throw new HttpError(403, "Only the person who paid can mark this settled");
  }

  const split = expense.splitDetails.find((s) => s.user.toString() === userId);
  if (!split) throw new HttpError(404, "Split not found");

  split.isSettled = true;
  await expense.save();

  // Settling emits no socket event, so without this a member who was offline would keep showing
  // a debt that is already paid (design.md D-010).
  await bumpRevisionFor(req, expense.trip, "expenses");

  return { success: true as const, message: "Debt settled" };
});

// GET /api/expenses/budgetDashBoard/:tripId — any member.
export const getBudgetDashboard = handle(expenseRoutes.budgetDashboard, async (input, req) => {
  const { trip } = currentTrip(req);
  const tripId = trip._id;

  const stats = await Expense.aggregate<{ _id: string | null; spent: number }>([
    { $match: { trip: new mongoose.Types.ObjectId(tripId) } },
    { $group: { _id: "$category", spent: { $sum: "$amount" } } },
  ]);

  const limits = trip.budget?.categories;
  const categoryBreakdown = BUDGET_CATEGORIES.map((category) => {
    const spent = stats.find((s) => s._id === category)?.spent ?? 0;
    const limit = limits?.[category] || 0;
    return {
      category,
      spent,
      limit,
      percentage: limit > 0 ? Math.min(100, (spent / limit) * 100) : 0,
    };
  });

  const totalSpent = categoryBreakdown.reduce((acc, curr) => acc + curr.spent, 0);
  const totalBudget = trip.budget?.total ?? 0;

  const recentExpenses = await Expense.find({ trip: tripId })
    .sort({ expenseDate: -1 })
    .limit(5)
    .populate<{ paidBy: Person }>("paidBy", "name imageUrl")
    .populate<{ participants: Person[] }>("participants", "name imageUrl")
    .populate<{ splitDetails: { user: Person; share: number; isSettled: boolean }[] }>({
      path: "splitDetails.user",
      select: "name imageUrl",
    });

  return success({
    totalBudget,
    totalSpent,
    remaining: Math.max(0, totalBudget - totalSpent),
    utilization: totalBudget > 0 ? (totalSpent / totalBudget) * 100 : 0,
    categories: categoryBreakdown,
    recentExpenses: wire(recentExpenses),
  });
});
