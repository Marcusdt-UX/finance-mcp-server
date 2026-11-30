// ============================================
// Stripe Financial Connections — portable client
// ============================================
// Bank balances + transactions through Stripe Financial Connections
// (https://docs.stripe.com/financial-connections).
//
// PORTABILITY CONTRACT — keep this file free of Node-only APIs, SQLite, and
// MCP. It only uses the global fetch / URLSearchParams / AbortController and
// imports nothing, so the same file can be copied into anke's Supabase edge
// functions (Deno) when anke's bank sync moves from SimpleFIN/Teller to
// Stripe. Storage and categorization live with the caller.
//
// Flow:
//   1. ensureCustomer()            — one Stripe Customer owns the linked accounts
//   2. createLinkSession()         — returns a client_secret for Stripe.js
//   3. (browser) stripe.collectFinancialConnectionsAccounts({ clientSecret })
//   4. getSessionAccounts()        — the fca_… accounts the user linked
//   5. subscribeTransactions()     — Stripe then refreshes transactions daily
//   6. listAccounts / listTransactions → normalizeAccount / normalizeTransaction
//
// Amounts from Stripe are integers in the smallest currency unit (cents).
// Normalized values are decimal dollars. Transaction sign: positive = money
// in, negative = money out (Stripe's own convention, verified against
// sandbox data before relying on it — see README).

export const STRIPE_API_BASE = "https://api.stripe.com/v1";

export interface StripeClientOptions {
  /** Secret (sk_…) or restricted (rk_…) key. Never a publishable key. */
  secretKey: string;
  /** Per-request timeout. Default 25s. */
  timeoutMs?: number;
  /** Pin an API version; omit to use the account's default. */
  apiVersion?: string;
  /** Inject fetch (tests, or runtimes without a global fetch). */
  fetch?: typeof fetch;
}

export interface StripeClient {
  livemode: boolean;
  request<T>(method: "GET" | "POST", path: string, params?: FormParams): Promise<T>;
}

type FormValue = string | number | boolean | undefined | null;
export type FormParams = Record<string, FormValue | FormValue[] | Record<string, FormValue>>;

/** Stripe's form encoding: arrays → key[]=v, objects → key[sub]=v. */
export function encodeForm(params: FormParams = {}): string {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const v of value) if (v != null) out.append(`${key}[]`, String(v));
    } else if (typeof value === "object") {
      for (const [sub, v] of Object.entries(value)) if (v != null) out.append(`${key}[${sub}]`, String(v));
    } else {
      out.append(key, String(value));
    }
  }
  return out.toString();
}

export class StripeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly type?: string,
  ) {
    super(message);
    this.name = "StripeApiError";
  }
}

export function createStripeClient(opts: StripeClientOptions): StripeClient {
  const key = opts.secretKey?.trim();
  if (!key) throw new Error("Stripe secret key is not set");
  if (key.startsWith("pk_")) throw new Error("That is a publishable key (pk_…). The server needs a secret (sk_…) or restricted (rk_…) key");
  const doFetch: typeof fetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const livemode = /^(sk|rk)_live_/.test(key);

  return {
    livemode,
    async request<T>(method: "GET" | "POST", path: string, params?: FormParams): Promise<T> {
      const body = encodeForm(params);
      const url = `${STRIPE_API_BASE}${path}${method === "GET" && body ? `?${body}` : ""}`;
      const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
      if (opts.apiVersion) headers["Stripe-Version"] = opts.apiVersion;
      if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await doFetch(url, {
          method,
          headers,
          body: method === "POST" ? body : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          throw new Error(`Stripe request timed out after ${Math.round(timeoutMs / 1000)}s (${method} ${path})`);
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
      const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: string; type?: string } };
      if (!res.ok) {
        const e = json.error ?? {};
        throw new StripeApiError(`Stripe ${res.status}: ${e.message ?? "request failed"}`, res.status, e.code, e.type);
      }
      return json as T;
    },
  };
}

// ---- Stripe object shapes (only the fields we read) ----

type CurrencyMap = Record<string, number>;

export interface FcAccount {
  id: string; // fca_…
  object: "financial_connections.account";
  category: "cash" | "credit" | "investment" | "other";
  subcategory: "checking" | "savings" | "credit_card" | "line_of_credit" | "mortgage" | "other";
  display_name: string | null;
  institution_name: string;
  last4: string | null;
  livemode: boolean;
  status: "active" | "disconnected" | "inactive";
  permissions?: string[];
  subscriptions?: string[];
  balance: {
    as_of: number;
    type: "cash" | "credit";
    current: CurrencyMap;
    cash?: { available: CurrencyMap | null };
    credit?: { used: CurrencyMap | null };
  } | null;
  balance_refresh: { status: "pending" | "succeeded" | "failed"; last_attempted_at: number; next_refresh_available_at?: number | null } | null;
  transaction_refresh: { id: string; status: "pending" | "succeeded" | "failed"; last_attempted_at: number; next_refresh_available_at: number | null } | null;
}

export interface FcTransaction {
  id: string; // fctxn_…
  object: "financial_connections.transaction";
  account: string;
  amount: number; // smallest currency unit, signed
  currency: string;
  description: string;
  status: "pending" | "posted" | "void";
  status_transitions?: { posted_at: number | null; void_at: number | null };
  transacted_at: number;
  transaction_refresh: string;
  updated: number;
}

interface StripeList<T> {
  object: "list";
  data: T[];
  has_more: boolean;
}

export interface FcSession {
  id: string;
  client_secret: string;
  livemode: boolean;
  accounts: StripeList<FcAccount>;
}

// ---- API calls ----

/** Create the Stripe Customer that owns the linked accounts. */
export async function createCustomer(client: StripeClient, description: string): Promise<string> {
  const c = await client.request<{ id: string }>("POST", "/customers", { description });
  return c.id;
}

/** Return `existingId` if it still exists, else create a new Customer. */
export async function ensureCustomer(client: StripeClient, existingId: string | null, description: string): Promise<string> {
  if (existingId) {
    try {
      const c = await client.request<{ id: string; deleted?: boolean }>("GET", `/customers/${existingId}`);
      if (!c.deleted) return c.id;
    } catch (e) {
      if (!(e instanceof StripeApiError && e.status === 404)) throw e;
    }
  }
  return createCustomer(client, description);
}

export const DEFAULT_PERMISSIONS = ["balances", "transactions"] as const;

/** Start a linking session. Hand `client_secret` to Stripe.js. */
export async function createLinkSession(
  client: StripeClient,
  customerId: string,
  opts: { permissions?: readonly string[]; prefetch?: readonly string[]; country?: string } = {},
): Promise<FcSession> {
  return client.request<FcSession>("POST", "/financial_connections/sessions", {
    "account_holder": { type: "customer", customer: customerId },
    permissions: [...(opts.permissions ?? DEFAULT_PERMISSIONS)],
    prefetch: [...(opts.prefetch ?? ["balances", "transactions"])],
    filters: { country: opts.country ?? "US" },
  });
}

/** Accounts linked in a finished session (all pages). */
export async function getSessionAccounts(client: StripeClient, sessionId: string): Promise<FcAccount[]> {
  const s = await client.request<FcSession>("GET", `/financial_connections/sessions/${sessionId}`);
  const accounts = [...s.accounts.data];
  // A session lists its accounts inline; page through if Stripe truncated it.
  let more = s.accounts.has_more;
  while (more && accounts.length) {
    const page = await client.request<StripeList<FcAccount>>("GET", "/financial_connections/accounts", {
      session: sessionId,
      limit: 100,
      starting_after: accounts[accounts.length - 1].id,
    });
    accounts.push(...page.data);
    more = page.has_more;
  }
  return accounts;
}

export async function getAccount(client: StripeClient, accountId: string): Promise<FcAccount> {
  return client.request<FcAccount>("GET", `/financial_connections/accounts/${accountId}`);
}

/** All accounts a Customer has linked (any status). */
export async function listCustomerAccounts(client: StripeClient, customerId: string): Promise<FcAccount[]> {
  const out: FcAccount[] = [];
  let starting_after: string | undefined;
  for (;;) {
    const page = await client.request<StripeList<FcAccount>>("GET", "/financial_connections/accounts", {
      account_holder: { customer: customerId },
      limit: 100,
      starting_after,
    });
    out.push(...page.data);
    if (!page.has_more || !page.data.length) return out;
    starting_after = page.data[page.data.length - 1].id;
  }
}

/** Turn on daily transaction refreshes (also triggers one now). */
export async function subscribeTransactions(client: StripeClient, accountId: string): Promise<FcAccount> {
  return client.request<FcAccount>("POST", `/financial_connections/accounts/${accountId}/subscribe`, { features: ["transactions"] });
}

/**
 * Ask Stripe to refresh balance and/or transactions. Asynchronous: the
 * returned account shows the refresh as `pending`. Returns null (no error)
 * when Stripe refuses because a refresh is already running or not yet
 * allowed — callers should just use the data already available.
 */
export async function requestRefresh(
  client: StripeClient,
  accountId: string,
  features: ("balance" | "transactions")[],
): Promise<FcAccount | null> {
  try {
    return await client.request<FcAccount>("POST", `/financial_connections/accounts/${accountId}/refresh`, { features });
  } catch (e) {
    if (e instanceof StripeApiError && e.status === 400) return null;
    throw e;
  }
}

export async function disconnectAccount(client: StripeClient, accountId: string): Promise<void> {
  await client.request("POST", `/financial_connections/accounts/${accountId}/disconnect`);
}

/** Transactions for one account transacted at or after `sinceEpoch` (all pages). */
export async function listTransactions(client: StripeClient, accountId: string, sinceEpoch?: number): Promise<FcTransaction[]> {
  const out: FcTransaction[] = [];
  let starting_after: string | undefined;
  for (;;) {
    const page = await client.request<StripeList<FcTransaction>>("GET", "/financial_connections/transactions", {
      account: accountId,
      limit: 100,
      starting_after,
      transacted_at: sinceEpoch != null ? { gte: sinceEpoch } : undefined,
    });
    out.push(...page.data);
    if (!page.has_more || !page.data.length) return out;
    starting_after = page.data[page.data.length - 1].id;
  }
}

// ---- Normalization (provider-neutral shapes) ----

export type NormalizedAccountType = "checking" | "savings" | "credit" | "loan" | "investment" | "other";

export interface NormalizedAccount {
  provider_id: string; // fca_…
  name: string;
  institution: string;
  type: NormalizedAccountType;
  /** Decimal. For credit/loan: amount OWED, as a positive number. */
  balance: number | null;
  currency: string;
  balance_date: string | null; // YYYY-MM-DD
  status: FcAccount["status"];
}

export interface NormalizedTransaction {
  provider_id: string; // fctxn_…
  account_provider_id: string;
  amount: number; // decimal; + in, − out
  currency: string;
  description: string;
  date: string; // YYYY-MM-DD (UTC)
  status: FcTransaction["status"];
}

const toDate = (epoch: number) => new Date(epoch * 1000).toISOString().slice(0, 10);

export function accountType(a: Pick<FcAccount, "category" | "subcategory">): NormalizedAccountType {
  if (a.subcategory === "mortgage") return "loan";
  if (a.category === "credit") return "credit";
  if (a.category === "investment") return "investment";
  if (a.subcategory === "savings") return "savings";
  if (a.category === "cash") return "checking";
  return "other";
}

export function accountName(a: Pick<FcAccount, "display_name" | "institution_name" | "last4">): string {
  const base = a.display_name || a.institution_name || "Account";
  return a.last4 && !base.includes(a.last4) ? `${base} ••${a.last4}` : base;
}

export function normalizeAccount(a: FcAccount): NormalizedAccount {
  const type = accountType(a);
  let balance: number | null = null;
  let currency = "USD";
  if (a.balance?.current) {
    const [cur, cents] = Object.entries(a.balance.current)[0] ?? [];
    if (cur != null && cents != null) {
      currency = cur.toUpperCase();
      // Stripe: positive = owed TO the holder, negative = owed BY the holder.
      const signed = cents / 100;
      // We store debts as a positive amount owed (a card in credit goes negative).
      balance = type === "credit" || type === "loan" ? -signed : signed;
    }
  }
  return {
    provider_id: a.id,
    name: accountName(a),
    institution: a.institution_name || "Bank",
    type,
    balance,
    currency,
    balance_date: a.balance?.as_of ? toDate(a.balance.as_of) : null,
    status: a.status,
  };
}

export function normalizeTransaction(t: FcTransaction): NormalizedTransaction {
  return {
    provider_id: t.id,
    account_provider_id: t.account,
    amount: t.amount / 100,
    currency: (t.currency || "usd").toUpperCase(),
    description: (t.description || "Transaction").trim(),
    // Posted date lines up with what banks (and SimpleFIN) report; fall back to the transaction date.
    date: toDate(t.status_transitions?.posted_at ?? t.transacted_at),
    status: t.status,
  };
}
