// Tests for the Stripe Financial Connections client and local adapter,
// against a fake Stripe API (no network, no keys).
// Run: npm test

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createStripeClient,
  encodeForm,
  listTransactions,
  normalizeAccount,
  normalizeTransaction,
  accountType,
  type FcAccount,
  type FcTransaction,
} from "../src/providers/stripe-fc.js";

const acct = (over: Partial<FcAccount> = {}): FcAccount => ({
  id: "fca_1",
  object: "financial_connections.account",
  category: "cash",
  subcategory: "checking",
  display_name: "Everyday Checking",
  institution_name: "StripeBank",
  last4: "6789",
  livemode: false,
  status: "active",
  balance: { as_of: 1764460800, type: "cash", current: { usd: 123456 }, cash: { available: { usd: 120000 } } },
  balance_refresh: { status: "succeeded", last_attempted_at: 1764460800 },
  transaction_refresh: { id: "fctxnref_1", status: "succeeded", last_attempted_at: 1764460800, next_refresh_available_at: null },
  ...over,
});

const txn = (over: Partial<FcTransaction> = {}): FcTransaction => ({
  id: "fctxn_1",
  object: "financial_connections.transaction",
  account: "fca_1",
  amount: -1000,
  currency: "usd",
  description: "Rocket Rides",
  status: "posted",
  status_transitions: { posted_at: 1764460800, void_at: null },
  transacted_at: 1764374400, // 2025-11-29
  transaction_refresh: "fctxnref_1",
  updated: 1764460800,
  ...over,
});

/** Fake fetch that records calls and answers from a route table. */
function fakeStripe(routes: Record<string, (url: URL, body: URLSearchParams) => unknown>) {
  const calls: { method: string; url: URL; body: URLSearchParams; auth: string | null }[] = [];
  const fetchImpl = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = new URLSearchParams(typeof init.body === "string" ? init.body : "");
    const headers = init.headers as Record<string, string>;
    calls.push({ method, url, body, auth: headers?.Authorization ?? null });
    const key = `${method} ${url.pathname.replace("/v1", "")}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ error: { message: `no route ${key}` } }), { status: 404 });
    const out = handler(url, body);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("encodeForm uses Stripe's bracket syntax", () => {
  const s = decodeURIComponent(encodeForm({ permissions: ["balances", "transactions"], account_holder: { type: "customer", customer: "cus_1" }, x: undefined }));
  assert.equal(s, "permissions[]=balances&permissions[]=transactions&account_holder[type]=customer&account_holder[customer]=cus_1");
});

test("client rejects publishable keys and detects live mode", () => {
  assert.throws(() => createStripeClient({ secretKey: "pk_test_123" }), /publishable/);
  assert.equal(createStripeClient({ secretKey: "sk_test_x" }).livemode, false);
  assert.equal(createStripeClient({ secretKey: "rk_live_x" }).livemode, true);
});

test("client surfaces Stripe error messages", async () => {
  const { fetchImpl } = fakeStripe({
    "GET /financial_connections/accounts/fca_x": () => new Response(JSON.stringify({ error: { message: "No such account", code: "resource_missing" } }), { status: 404 }),
  });
  const c = createStripeClient({ secretKey: "sk_test_x", fetch: fetchImpl });
  await assert.rejects(c.request("GET", "/financial_connections/accounts/fca_x"), /Stripe 404: No such account/);
});

test("account types map from Stripe category/subcategory", () => {
  assert.equal(accountType({ category: "cash", subcategory: "checking" }), "checking");
  assert.equal(accountType({ category: "cash", subcategory: "savings" }), "savings");
  assert.equal(accountType({ category: "credit", subcategory: "credit_card" }), "credit");
  assert.equal(accountType({ category: "credit", subcategory: "mortgage" }), "loan");
  assert.equal(accountType({ category: "investment", subcategory: "other" }), "investment");
});

test("balances: cents → dollars; credit stored as positive amount owed", () => {
  const cash = normalizeAccount(acct());
  assert.equal(cash.balance, 1234.56);
  assert.equal(cash.currency, "USD");
  assert.equal(cash.name, "Everyday Checking ••6789");
  assert.equal(cash.balance_date, "2025-11-30");

  const card = normalizeAccount(acct({ category: "credit", subcategory: "credit_card", balance: { as_of: 1764460800, type: "credit", current: { usd: -45012 } } }));
  assert.equal(card.type, "credit");
  assert.equal(card.balance, 450.12);

  assert.equal(normalizeAccount(acct({ balance: null })).balance, null);
});

test("transactions: cents → signed dollars, posted date (UTC)", () => {
  const t = normalizeTransaction(txn());
  assert.equal(t.amount, -10);
  assert.equal(t.date, "2025-11-30"); // posted date, like SimpleFIN
  assert.equal(normalizeTransaction(txn({ status_transitions: undefined })).date, "2025-11-29");
  assert.equal(t.currency, "USD");
  assert.equal(normalizeTransaction(txn({ amount: 250000, description: "PAYROLL ACME" })).amount, 2500);
});

test("listTransactions pages and passes the date filter", async () => {
  const pages = [
    { object: "list", has_more: true, data: [txn({ id: "fctxn_1" }), txn({ id: "fctxn_2" })] },
    { object: "list", has_more: false, data: [txn({ id: "fctxn_3" })] },
  ];
  let i = 0;
  const { fetchImpl, calls } = fakeStripe({ "GET /financial_connections/transactions": () => pages[i++] });
  const c = createStripeClient({ secretKey: "sk_test_x", fetch: fetchImpl });
  const all = await listTransactions(c, "fca_1", 1700000000);
  assert.deepEqual(all.map((t) => t.id), ["fctxn_1", "fctxn_2", "fctxn_3"]);
  assert.equal(calls[0].url.searchParams.get("account"), "fca_1");
  assert.equal(calls[0].url.searchParams.get("transacted_at[gte]"), "1700000000");
  assert.equal(calls[1].url.searchParams.get("starting_after"), "fctxn_2");
  assert.equal(calls[0].auth, "Bearer sk_test_x");
});

// ---- local adapter, end to end against a temp SQLite file ----

let store: typeof import("../src/store/stripe.js");
let db: typeof import("../src/store/db.js");

before(async () => {
  process.env.FINANCE_DB_PATH = join(mkdtempSync(join(tmpdir(), "finmcp-")), "finance.db");
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  db = await import("../src/store/db.js");
  store = await import("../src/store/stripe.js");
});

test("fetchStripe maps posted transactions and skips pending/void", async () => {
  db.setMeta("stripe_fc_accounts:test", JSON.stringify(["fca_1", "fca_card"]));
  const card = acct({ id: "fca_card", category: "credit", subcategory: "credit_card", display_name: "Rewards Card", last4: "0001", balance: { as_of: 1764460800, type: "credit", current: { usd: -9999 } } });
  const { fetchImpl } = fakeStripe({
    "GET /financial_connections/accounts/fca_1": () => acct(),
    "GET /financial_connections/accounts/fca_card": () => card,
    "POST /financial_connections/accounts/fca_1/refresh": () => acct(),
    "POST /financial_connections/accounts/fca_card/refresh": () => new Response(JSON.stringify({ error: { message: "refresh already pending" } }), { status: 400 }),
    "GET /financial_connections/transactions": (url) =>
      url.searchParams.get("account") === "fca_1"
        ? { object: "list", has_more: false, data: [txn(), txn({ id: "fctxn_p", status: "pending" }), txn({ id: "fctxn_v", status: "void" }), txn({ id: "fctxn_pay", amount: 300000, description: "ACME PAYROLL" })] }
        : { object: "list", has_more: false, data: [txn({ id: "fctxn_nf", account: "fca_card", amount: -1599, description: "NETFLIX.COM" })] },
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const r = await store.fetchStripe(0);
    assert.deepEqual(r.accounts.map((a) => [a.external_id, a.type, a.balance]), [
      ["fc:fca_1", "checking", 1234.56],
      ["fc:fca_card", "credit", 99.99],
    ]);
    assert.deepEqual(r.txns.map((t) => [t.id, t.amount, t.category]), [
      ["fc:fctxn_1", -10, "other"],
      ["fc:fctxn_pay", 3000, "income"],
      ["fc:fctxn_nf", -15.99, "subscriptions"],
    ]);
    assert.equal(r.txns[2].account, "Rewards Card ••0001");

    // re-inserting the same batch is a no-op
    assert.equal(db.insertTransactions(r.txns).inserted, 3);
    assert.equal(db.insertTransactions(r.txns).inserted, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("inactive accounts are reported, not synced", async () => {
  db.setMeta("stripe_fc_accounts:test", JSON.stringify(["fca_1"]));
  const { fetchImpl } = fakeStripe({ "GET /financial_connections/accounts/fca_1": () => acct({ status: "inactive" }) });
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const r = await store.fetchStripe(0);
    assert.equal(r.accounts.length, 0);
    assert.match(r.warnings[0], /inactive/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("db path: unexpanded extension placeholders don't resolve against cwd", async () => {
  const { resolveDbPath } = await import("../src/store/db.js");
  const fallback = resolveDbPath(undefined);
  assert.match(fallback, /data[\\/]finance\.db$/);
  assert.equal(resolveDbPath(""), fallback);
  assert.equal(resolveDbPath("${user_config.db_path}"), fallback);
  const expanded = resolveDbPath("${__dirname}/data/finance.db");
  assert.ok(!expanded.includes("${"));
  assert.match(expanded, /data[\\/]finance\.db$/);
  assert.equal(resolveDbPath("C:/x/finance.db"), "C:/x/finance.db");
});

test("reconcile: SimpleFIN copies of Stripe transactions are removed, repeats kept", () => {
  const now = new Date().toISOString();
  const row = (id: string, txn_date: string, amount: number, account: string, desc: string) => ({
    id, txn_date, amount, account, description: desc, raw_description: desc, merchant_key: desc.toLowerCase(),
    category: "other" as const, institution: "Chase", is_recurring: false, account_id: account, user_id: "local", created_at: now,
  });
  db.insertTransactions([
    row("sf:a", "2026-11-19", -9.99, "CHASE COLLEGE (4071)", "GOOGLE *WEBTOON"),
    row("sf:b", "2026-11-20", -2, "CHASE COLLEGE (4071)", "ROBINHOOD Funds XXXXX8779"),
    row("sf:c", "2026-11-20", -2, "CHASE COLLEGE (4071)", "ROBINHOOD Funds XXXXX8779 second"),
    row("sf:other-acct", "2026-11-20", -2, "Savor (7630)", "ROBINHOOD"),
    row("sf:far", "2026-10-01", -9.99, "CHASE COLLEGE (4071)", "GOOGLE *WEBTOON"),
    row("fc:fctxn_w", "2026-11-18", -9.99, "CHASE COLLEGE ••4071", "GOOGLE *WEBTOON Manga 855"),
    row("fc:fctxn_r", "2026-11-20", -2, "CHASE COLLEGE ••4071", "ROBINHOOD Funds 831728779"),
  ]);
  const { removed } = db.reconcileWithStripe();
  assert.equal(removed, 2);
  const ids = db.allTransactions({ from: "2026-09-01" }).map((t) => t.id).sort();
  assert.ok(ids.includes("sf:c"), "second real $2 charge kept");
  assert.ok(ids.includes("sf:other-acct"), "other account untouched");
  assert.ok(ids.includes("sf:far"), "outside the date window untouched");
  assert.ok(!ids.includes("sf:a") && !ids.includes("sf:b"));
  assert.equal(db.reconcileWithStripe().removed, 0, "idempotent");
});

test("account last4 parsing", () => {
  assert.equal(db.accountLast4("CHASE COLLEGE ••4071"), "4071");
  assert.equal(db.accountLast4("CHASE COLLEGE (4071)"), "4071");
  assert.equal(db.accountLast4("WELLS FARGO ACTIVE CASH VISA CARD ...0053 (0053)"), "0053");
  assert.equal(db.accountLast4("Freedom Unlimited"), null);
});

test("sync adopts accounts linked on Stripe but missing locally", async () => {
  db.setMeta("stripe_fc_accounts:test", JSON.stringify(["fca_1"]));
  db.setMeta("stripe_customer_id:test", "cus_1");
  const gs = acct({ id: "fca_gs", category: "cash", subcategory: "savings", display_name: "Online Savings", institution_name: "Marcus by Goldman Sachs", last4: "7565" });
  const subscribed: string[] = [];
  const sinces: Record<string, string | null> = {};
  const { fetchImpl } = fakeStripe({
    "GET /financial_connections/accounts": (url) => {
      assert.equal(url.searchParams.get("account_holder[customer]"), "cus_1");
      return { object: "list", has_more: false, data: [acct(), gs, acct({ id: "fca_old", status: "disconnected" })] };
    },
    "POST /financial_connections/accounts/fca_gs/subscribe": () => { subscribed.push("fca_gs"); return gs; },
    "GET /financial_connections/accounts/fca_1": () => acct(),
    "GET /financial_connections/accounts/fca_gs": () => gs,
    "POST /financial_connections/accounts/fca_1/refresh": () => acct(),
    "POST /financial_connections/accounts/fca_gs/refresh": () => gs,
    "GET /financial_connections/transactions": (url) => {
      sinces[url.searchParams.get("account")!] = url.searchParams.get("transacted_at[gte]");
      return { object: "list", has_more: false, data: [] };
    },
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const now = Math.floor(Date.now() / 1000);
    const r = await store.fetchStripe(now - 86400);
    assert.deepEqual(r.adopted, ["Online Savings ••7565"]);
    assert.deepEqual(subscribed, ["fca_gs"]);
    assert.deepEqual(store.linkedAccountIds().sort(), ["fca_1", "fca_gs"]);
    assert.equal(r.accounts.length, 2);
    assert.ok(Number(sinces.fca_gs) < now - 100 * 86400, "new account pulls full history");
    assert.ok(Number(sinces.fca_1) >= now - 2 * 86400, "known account pulls recent only");
    assert.deepEqual((await store.fetchStripe(now)).adopted, [], "second sync adopts nothing");
  } finally {
    globalThis.fetch = realFetch;
  }
});
