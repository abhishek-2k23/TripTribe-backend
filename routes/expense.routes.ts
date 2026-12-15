// routes/expense.routes.ts

import { expenseRoutes } from "../contract/expenses.ts";
import {
  addExpense,
  getBudgetDashboard,
  getTripDebts,
  getTripDebtsByTrip,
  settleDebt,
} from "../controllers/expense.controller.ts";
import { contractRouter, register } from "../lib/http.ts";
import { protect } from "../middleware/auth.ts";
import { requireTripMember } from "../middleware/membership.ts";

const router = contractRouter("/expenses");

register(router, expenseRoutes.add, protect, requireTripMember(["owner", "editor"]), addExpense);

// Both spellings are in use by the web and mobile clients.
register(router, expenseRoutes.debts, protect, requireTripMember(), getTripDebts);
register(router, expenseRoutes.tripDebts, protect, requireTripMember(), getTripDebtsByTrip);

// No tripId in the body — settle resolves the trip from the expense and checks that the caller is
// the person owed (design.md D-012).
register(router, expenseRoutes.settle, protect, settleDebt);

register(router, expenseRoutes.budgetDashboard, protect, requireTripMember(), getBudgetDashboard);

export default router.router;
