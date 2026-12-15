// contract/expenses.ts — expenses, who owes whom in a trip, and the trip's budget dashboard.
//
// Every person field (`paidBy`, `participants[]`, `splitDetails[].user`, settle `userId`) is a
// Mongo user `_id`. Amounts are in the trip's budget currency: an expense's own `currency` field
// defaults to USD and has never been set by a client.

import { z } from "zod";

import { Acknowledged, Id, IsoDateTime, ok, ref, route } from "./http.ts";
import { BUDGET_CATEGORIES } from "./trips.ts";
import { UserSummary } from "./users.ts";

/** The same six categories a trip budget has. */
export const EXPENSE_CATEGORIES = BUDGET_CATEGORIES;
export const ExpenseCategory = z.enum(EXPENSE_CATEGORIES);
export type ExpenseCategory = z.infer<typeof ExpenseCategory>;

/** `none` writes no split details. `equally` and `selected` both split evenly today. */
export const SPLIT_TYPES = ["equally", "selected", "none"] as const;
export const SplitType = z.enum(SPLIT_TYPES);
export type SplitType = z.infer<typeof SplitType>;

export const SplitDetail = z.object({
  /** The debtor. */
  user: ref(UserSummary),
  /** What this debtor owes the payer. */
  share: z.number(),
  isSettled: z.boolean(),
});
export type SplitDetail = z.infer<typeof SplitDetail>;

export const Expense = z.object({
  _id: Id,
  trip: Id,
  title: z.string(),
  description: z.string().nullish(),
  amount: z.number(),
  /** Model default `USD`, never set by a client; show the trip's budget currency instead. */
  currency: z.string(),
  category: ExpenseCategory,
  paidBy: ref(UserSummary),
  recordedBy: ref(UserSummary),
  splitType: SplitType,
  /** The payer is always included. */
  participants: z.array(ref(UserSummary)),
  /** Excludes the payer; empty when `splitType` is `none`. */
  splitDetails: z.array(SplitDetail),
  expenseDate: IsoDateTime,
  /** The idempotency key it was created with, when the client sent one. */
  clientRef: z.string().nullish(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Expense = z.infer<typeof Expense>;

export const AddExpenseBody = z.object({
  /** Ignored: the path's trip id is authoritative. Kept so older clients don't break. */
  selectedTripId: z.string().nullish(),
  title: z
    .string({ error: "Give the expense a title." })
    .refine((value) => value.trim().length > 0, "Give the expense a title."),
  description: z.string().nullish(),
  amount: z
    .number({ error: (issue) => (issue.input === undefined ? "Amount is required." : "Amount must be a number.") })
    .positive("Amount must be more than zero."),
  /** Defaults to `Other`. */
  category: ExpenseCategory.optional(),
  /** Defaults to `none`. */
  splitType: SplitType.optional(),
  /** Trip members' user ids. The payer is added automatically. */
  participants: z
    .array(z.string().regex(/^[a-f\d]{24}$/i, "Each participant must be a trip member's id."), {
      error: "participants must be a list of member ids.",
    })
    .optional(),
  /** A trip member's user id; defaults to the signed-in user (an empty string does too). */
  paidBy: z
    .string({ error: "paidBy must be a trip member's id." })
    .regex(/^([a-f\d]{24})?$/i, "paidBy must be a trip member's id.")
    .nullish(),
  /** Idempotency key; a replay returns the existing expense with 200 instead of 201. */
  clientRef: z.string().nullish(),
});
export type AddExpenseBody = z.input<typeof AddExpenseBody>;

export const Debt = z.object({
  from: UserSummary,
  to: UserSummary,
  amount: z.number(),
  title: z.string(),
  recordedBy: Id,
  expenseId: Id,
});
export type Debt = z.infer<typeof Debt>;

export const TravelerBalance = z.object({
  user: UserSummary,
  /** Positive: owed money. Negative: owes money. */
  balance: z.number(),
});
export type TravelerBalance = z.infer<typeof TravelerBalance>;

/** `GET /expenses/debts/:tripId`: every unsettled split in the trip. */
export const DebtSummary = z.object({
  totalDebt: z.number(),
  /** The signed-in user's net balance (positive when owed). */
  yourBalance: z.number(),
  debts: z.array(Debt),
  travelerBalances: z.array(TravelerBalance),
});
export type DebtSummary = z.infer<typeof DebtSummary>;

export const SettleDebtBody = z.object({
  expenseId: z.string({ error: "Invalid expense id" }).regex(/^[a-f\d]{24}$/i, "Invalid expense id"),
  /** The debtor whose split is settled. An unknown one is a 404. */
  userId: z.string().nullish(),
});
export type SettleDebtBody = z.input<typeof SettleDebtBody>;

export const BudgetCategoryStat = z.object({
  category: ExpenseCategory,
  spent: z.number(),
  limit: z.number(),
  /** Spent as a percentage of the limit, clamped to 0..100. */
  percentage: z.number(),
});
export type BudgetCategoryStat = z.infer<typeof BudgetCategoryStat>;

/** `GET /expenses/budgetDashBoard/:tripId`. */
export const BudgetDashboard = z.object({
  totalBudget: z.number(),
  totalSpent: z.number(),
  /** Never below zero, so it can't show an overspend. */
  remaining: z.number(),
  /** Percentage of the total budget spent; can exceed 100. */
  utilization: z.number(),
  categories: z.array(BudgetCategoryStat),
  /** At most five, newest expense date first, with people populated. */
  recentExpenses: z.array(Expense),
});
export type BudgetDashboard = z.infer<typeof BudgetDashboard>;

export const expenseRoutes = {
  /** Owner or editor. 201 when created; 200 with the existing expense when `clientRef` was seen before. */
  add: route({ method: "POST", path: "/expenses/add/:tripId", body: AddExpenseBody, response: ok(Expense) }),
  /** Any member. */
  debts: route({ method: "GET", path: "/expenses/debts/:tripId", response: ok(DebtSummary) }),
  /** Older spelling of `debts`, still used by clients. */
  tripDebts: route({ method: "GET", path: "/expenses/trip/:tripId/debts", response: ok(DebtSummary) }),
  /** Only the payer (the person owed) can mark a split settled: 403 otherwise. */
  settle: route({ method: "POST", path: "/expenses/settle", body: SettleDebtBody, response: Acknowledged }),
  /** Any member. The path really is spelled `budgetDashBoard`, and it is case-sensitive. */
  budgetDashboard: route({ method: "GET", path: "/expenses/budgetDashBoard/:tripId", response: ok(BudgetDashboard) }),
};
