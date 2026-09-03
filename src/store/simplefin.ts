// ============================================
// SimpleFIN Bridge — live balances + transactions
// ============================================
// Read-only bank aggregation (https://bridge.simplefin.org). Ported from
// anke's simplefin-sync. Two differences here: (1) no server — the access
// URL (a bank credential) lives locally in the meta table / env; (2) data
// maps into the local SQLite store instead of Supabase.
//
// SimpleFIN signs amounts positive = credit (money in), negative = debit
// (money out) — already our convention, so no inversion (unlike the RM CSV).

import { merchantKey } from "../core/planner.js";
import type { SpendingCategory } from "../core/types.js";
import { getMeta, setMeta, type StoredAccount, type StoredTxn } from "./db.js";

const ACCESS_URL_KEY = "simplefin_access_url";

// A stalled bank (e.g. one connection stuck on "auth required") must not hang
// the whole request until Claude Desktop kills the server. Bound every network
// call so a slow provider fails fast with a readable error instead. Override
// with SIMPLEFIN_TIMEOUT_MS.
const FETCH_TIMEOUT_MS = Number(process.env.SIMPLEFIN_TIMEOUT_MS) || 25_000;

/** fetch() with a hard timeout. Translates an abort into a clear message. */
async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = FETCH_TIMEOUT_MS, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...rest, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(
        `SimpleFIN request timed out after ${Math.round(timeoutMs / 1000)}s — ` +
          `the bank aggregator is slow or a linked bank needs re-authentication. Try again shortly.`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface SfTransaction {
  id: string;
  posted: number; // unix seconds
  amount: string; // signed decimal string
  description: string;
  pending?: boolean;
}
interface SfAccount {
  id: string;
  name: string;
  currency: string;
  balance: string;
  "balance-date"?: number;
  org?: { name?: string; domain?: string };
  transactions?: SfTransaction[];
}
interface SfAccountsResponse {
  errors: string[];
  accounts: SfAccount[];
}

// ---- Category inference (descriptor keyword match → our enum) ----
const CATEGORY_RULES: { category: SpendingCategory; keywords: string[] }[] = [
  { category: "income", keywords: ["payroll", "direct dep", "salary", "paycheck", "interest paid", "refund", "irs treas", "tax ref"] },
  { category: "housing", keywords: ["rent", "mortgage", "hoa "] },
  { category: "utilities", keywords: ["electric", "water bill", "utility", "comcast", "xfinity", "internet", "verizon", "t-mobile", "at&t", "spectrum"] },
  { category: "groceries", keywords: ["kroger", "whole foods", "trader joe", "aldi", "safeway", "publix", "wegmans", "grocery", "heb ", "food lion", "meijer", "sam's club", "samsclub"] },
  { category: "dining", keywords: ["restaurant", "mcdonald", "chipotle", "starbucks", "coffee", "doordash", "uber eats", "grubhub", "chick-fil-a", "taco", "pizza", "cafe", "bakery", "wendy", "burger"] },
  { category: "transport", keywords: ["uber", "lyft", "shell", "chevron", "exxon", "marathon", "bp ", "gas station", "parking", "transit", "toll", "delta air", "united air", "american air", "southwest"] },
  { category: "subscriptions", keywords: ["netflix", "spotify", "hulu", "disney", "apple.com", "youtube", "prime video", "hbo", "paramount", "peacock", "audible", "patreon", "openai", "anthropic", "chatgpt", "elevenlabs", "google one", "proton", "kindle"] },
  { category: "entertainment", keywords: ["cinema", "theatre", "theater", "amc ", "gqt", "steam", "playstation", "xbox", "nintendo", "ticketmaster", "eventbrite"] },
  { category: "health", keywords: ["pharmacy", "cvs", "walgreens", "gym", "fitness", "medical", "dental", "clinic", "doctor", "gifthealth"] },
  { category: "shopping", keywords: ["amazon", "target", "walmart", "costco", "best buy", "ebay", "etsy", "ikea", "home depot", "lowe's", "nike", "shein", "temu", "shutterfly"] },
  { category: "transfers", keywords: ["transfer", "zelle", "venmo", "cash app", "paypal", "wire ", "ach ", "withdrawal", "atm ", "credit card payment", "payment thank you", "autopay"] },
];

function categorize(description: string, amount: number): SpendingCategory {
  const desc = description.toLowerCase();
  for (const rule of CATEGORY_RULES) {
    if (rule.keywords.some((k) => desc.includes(k))) return rule.category;
  }
  return amount > 0 ? "income" : "other";
}

function inferAccountType(name: string): string {
  const n = name.toLowerCase();
  if (
    n.includes("credit") || n.includes("card") || n.includes("visa") ||
    n.includes("mastercard") || n.includes("amex") || n.includes("american express") ||
    n.includes("discover it") || n.includes("rewards") || n.includes("savor") ||
    n.includes("freedom") || n.includes("sapphire") || n.includes("gold card")
  ) return "credit";
  if (n.includes("savings") || n.includes("save")) return "savings";
  if (n.includes("loan") || n.includes("mortgage")) return "loan";
  if (n.includes("invest") || n.includes("brokerage") || n.includes("401k") || n.includes("ira") || n.includes("roth"))
    return "investment";
  return "checking";
}

/** Split credentials out of the access URL (some fetch stacks reject creds-in-URL). */
function parseAccessUrl(accessUrl: string): { baseUrl: string; authHeader: string } {
  const url = new URL(accessUrl);
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  url.username = "";
  url.password = "";
  const baseUrl = url.toString().replace(/\/$/, "");
  return { baseUrl, authHeader: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` };
}

/** Claim a one-time setup token → a durable access URL. */
export async function claimSetupToken(setupToken: string): Promise<string> {
  let claimUrl: string;
  try {
    claimUrl = Buffer.from(setupToken.trim(), "base64").toString("utf8");
  } catch {
    throw new Error("Invalid setup token (not base64)");
  }
  if (!claimUrl.startsWith("http")) throw new Error("Invalid setup token (decoded value is not a URL)");
  const res = await fetchWithTimeout(claimUrl, { method: "POST", headers: { "Content-Length": "0" } });
  if (!res.ok) throw new Error(`SimpleFIN claim failed (${res.status}) — setup tokens are one-time use; generate a fresh one`);
  const accessUrl = (await res.text()).trim();
  if (!accessUrl.startsWith("http")) throw new Error("SimpleFIN claim returned an unexpected response");
  return accessUrl;
}

async function fetchAccounts(accessUrl: string, sinceEpoch: number): Promise<SfAccountsResponse> {
  const { baseUrl, authHeader } = parseAccessUrl(accessUrl);
  const res = await fetchWithTimeout(`${baseUrl}/accounts?start-date=${sinceEpoch}`, {
    headers: { Authorization: authHeader },
  });
  if (res.status === 403) throw new Error("SimpleFIN access revoked — relink with a new setup token");
  if (!res.ok) throw new Error(`SimpleFIN accounts request failed (${res.status})`);
  return (await res.json()) as SfAccountsResponse;
}

// ---- Access URL storage (env override, else local meta table) ----
export function getAccessUrl(): string | null {
  return process.env.SIMPLEFIN_ACCESS_URL ?? getMeta(ACCESS_URL_KEY);
}
export function setAccessUrl(url: string): void {
  setMeta(ACCESS_URL_KEY, url);
}
export function hasConnection(): boolean {
  return !!getAccessUrl();
}

export interface SfSyncResult {
  accounts: { name: string; institution: string; type: string; balance: number; currency: string }[];
  transactions: StoredTxn[];
  warnings: string[];
}

/**
 * Fetch accounts + transactions since `sinceEpoch`. Returns balance rows
 * (as StoredAccount) and transactions mapped to StoredTxn (provider id →
 * stable `sf:` id so re-syncs dedupe). Does not write — the caller persists.
 */
export async function fetchSimplefin(
  accessUrl: string,
  sinceEpoch: number,
): Promise<{ accounts: StoredAccount[]; txns: StoredTxn[]; warnings: string[] }> {
  const data = await fetchAccounts(accessUrl, sinceEpoch);
  const now = new Date().toISOString();
  const accounts: StoredAccount[] = [];
  const txns: StoredTxn[] = [];

  for (const acct of data.accounts ?? []) {
    const type = inferAccountType(acct.name);
    const rawBalance = parseFloat(acct.balance) || 0;
    const balance = type === "credit" || type === "loan" ? Math.abs(rawBalance) : rawBalance;
    const institution = acct.org?.name || acct.org?.domain || "Bank";
    accounts.push({
      external_id: acct.id,
      name: acct.name,
      institution,
      type,
      balance,
      currency: acct.currency || "USD",
      balance_date: acct["balance-date"] ? new Date(acct["balance-date"] * 1000).toISOString().slice(0, 10) : null,
      last_synced_at: now,
    });

    for (const t of acct.transactions ?? []) {
      if (t.pending) continue;
      const amount = parseFloat(t.amount) || 0;
      const description = t.description || "Transaction";
      txns.push({
        id: `sf:${acct.id}:${t.id}`,
        account_id: acct.name,
        user_id: "local",
        amount,
        description,
        raw_description: description,
        merchant_key: merchantKey(description),
        category: categorize(description, amount),
        is_recurring: false,
        txn_date: new Date(t.posted * 1000).toISOString().slice(0, 10),
        account: acct.name,
        institution,
        created_at: now,
      });
    }
  }
  return { accounts, txns, warnings: data.errors ?? [] };
}
