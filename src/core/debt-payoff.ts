// ============================================
// Debt Payoff Planner — Pure Logic
// ============================================
// Month-by-month amortization across the user's debts under a fixed
// monthly budget. Two strategies:
//   avalanche — highest APR first (saves the most interest)
//   snowball  — smallest balance first (fastest early wins)
// Minimums are paid on every debt; whatever budget remains attacks
// the strategy's current target.

export type PayoffStrategy = "avalanche" | "snowball";

export interface DebtInput {
  id: string;
  name: string;
  balance: number; // amount owed today
  apr: number; // annual rate, percent (e.g. 24.99)
  minPayment: number; // monthly minimum, dollars
}

export interface DebtResult {
  id: string;
  name: string;
  /** 1-based month in which this debt hits zero */
  payoffMonth: number;
  interestPaid: number;
}

export interface PayoffPlan {
  strategy: PayoffStrategy;
  feasible: boolean; // budget covers all minimums & balances shrink
  months: number; // months until debt-free
  totalInterest: number;
  totalPaid: number;
  debtFreeDate: string; // YYYY-MM-DD (first of that month)
  perDebt: DebtResult[];
  /** Total balance remaining at the end of each month (for charts) */
  balanceByMonth: number[];
}

const MAX_MONTHS = 600; // 50 years — beyond this, call it infeasible

// ---- Defaults (used when the user hasn't entered APR / minimum) ----

/** Typical APR estimate by debt kind, percent. */
export function defaultApr(kind: "credit" | "loan" | "other"): number {
  switch (kind) {
    case "credit":
      return 24; // typical card APR
    case "loan":
      return 10;
    default:
      return 12;
  }
}

/** Typical minimum payment estimate: cards ~2% of balance, loans ~1.5%. */
export function defaultMinPayment(
  balance: number,
  kind: "credit" | "loan" | "other",
): number {
  const pct = kind === "credit" ? 0.02 : 0.015;
  return Math.max(25, round2(balance * pct));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Order debts by strategy priority (who gets the extra payment). */
function priorityOrder(
  debts: { id: string; balance: number; apr: number }[],
  strategy: PayoffStrategy,
): string[] {
  const sorted = [...debts].sort((a, b) =>
    strategy === "avalanche"
      ? b.apr - a.apr || a.balance - b.balance
      : a.balance - b.balance || b.apr - a.apr,
  );
  return sorted.map((d) => d.id);
}

/**
 * Simulate paying `monthlyBudget` per month across `debts`.
 * `today` is injectable for tests (defaults to now).
 */
export function simulatePayoff(
  debts: DebtInput[],
  monthlyBudget: number,
  strategy: PayoffStrategy,
  today: Date = new Date(),
): PayoffPlan {
  const active = debts
    .filter((d) => d.balance > 0)
    .map((d) => ({ ...d, interestPaid: 0, payoffMonth: 0 }));

  const emptyPlan = (feasible: boolean): PayoffPlan => ({
    strategy,
    feasible,
    months: 0,
    totalInterest: 0,
    totalPaid: 0,
    debtFreeDate: toMonthIso(today, 0),
    perDebt: [],
    balanceByMonth: [],
  });

  if (active.length === 0) return emptyPlan(true);

  const minTotal = active.reduce((s, d) => s + d.minPayment, 0);
  if (monthlyBudget <= 0 || monthlyBudget < minTotal) {
    // Budget can't even cover minimums — report infeasible with numbers
    return {
      ...emptyPlan(false),
      perDebt: active.map((d) => ({
        id: d.id,
        name: d.name,
        payoffMonth: 0,
        interestPaid: 0,
      })),
    };
  }

  let month = 0;
  let totalInterest = 0;
  let totalPaid = 0;
  const balanceByMonth: number[] = [];

  while (active.some((d) => d.balance > 0) && month < MAX_MONTHS) {
    month += 1;

    // 1) Accrue monthly interest
    for (const d of active) {
      if (d.balance <= 0) continue;
      const interest = round2((d.balance * (d.apr / 100)) / 12);
      d.balance = round2(d.balance + interest);
      d.interestPaid = round2(d.interestPaid + interest);
      totalInterest = round2(totalInterest + interest);
    }

    // 2) Pay minimums
    let budget = monthlyBudget;
    for (const d of active) {
      if (d.balance <= 0) continue;
      const pay = Math.min(d.minPayment, d.balance, budget);
      d.balance = round2(d.balance - pay);
      budget = round2(budget - pay);
      totalPaid = round2(totalPaid + pay);
      if (d.balance <= 0 && d.payoffMonth === 0) d.payoffMonth = month;
    }

    // 3) Extra attacks the strategy target(s)
    const order = priorityOrder(
      active.filter((d) => d.balance > 0),
      strategy,
    );
    for (const id of order) {
      if (budget <= 0) break;
      const d = active.find((x) => x.id === id)!;
      const pay = Math.min(budget, d.balance);
      d.balance = round2(d.balance - pay);
      budget = round2(budget - pay);
      totalPaid = round2(totalPaid + pay);
      if (d.balance <= 0 && d.payoffMonth === 0) d.payoffMonth = month;
    }

    balanceByMonth.push(
      round2(active.reduce((s, d) => s + Math.max(0, d.balance), 0)),
    );
  }

  const feasible = active.every((d) => d.balance <= 0);

  return {
    strategy,
    feasible,
    months: month,
    totalInterest,
    totalPaid,
    debtFreeDate: toMonthIso(today, month),
    perDebt: active
      .map((d) => ({
        id: d.id,
        name: d.name,
        payoffMonth: d.payoffMonth,
        interestPaid: d.interestPaid,
      }))
      .sort((a, b) => a.payoffMonth - b.payoffMonth),
    balanceByMonth,
  };
}

/** First of the month, `monthsAhead` months from `today`. */
function toMonthIso(today: Date, monthsAhead: number): string {
  const d = new Date(today.getFullYear(), today.getMonth() + monthsAhead, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}

export interface StrategyComparison {
  avalanche: PayoffPlan;
  snowball: PayoffPlan;
  /** Interest saved by avalanche vs snowball (>= 0 in normal cases) */
  interestSaved: number;
  monthsSaved: number;
}

export function compareStrategies(
  debts: DebtInput[],
  monthlyBudget: number,
  today: Date = new Date(),
): StrategyComparison {
  const avalanche = simulatePayoff(debts, monthlyBudget, "avalanche", today);
  const snowball = simulatePayoff(debts, monthlyBudget, "snowball", today);
  return {
    avalanche,
    snowball,
    interestSaved: round2(snowball.totalInterest - avalanche.totalInterest),
    monthsSaved: snowball.months - avalanche.months,
  };
}
