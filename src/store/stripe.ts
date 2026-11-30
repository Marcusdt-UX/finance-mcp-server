// ============================================
// Stripe Financial Connections — local adapter
// ============================================
// Glue between the portable client (../providers/stripe-fc.ts) and this
// app's local SQLite store: key lookup, which accounts are linked, the
// browser linking flow, and mapping Stripe data to StoredAccount/StoredTxn.
//
// Keys come from the environment (set by the desktop extension's settings),
// never from tool arguments, so they never pass through a chat.
//   STRIPE_SECRET_KEY       sk_… or rk_… (restricted key recommended)
//   STRIPE_PUBLISHABLE_KEY  pk_… (needed only to link a bank in the browser)

import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

import { merchantKey } from "../core/planner.js";
import { categorize } from "../core/categorize.js";
import {
  createStripeClient,
  createLinkSession,
  disconnectAccount,
  ensureCustomer,
  getAccount,
  getSessionAccounts,
  listCustomerAccounts,
  listTransactions,
  normalizeAccount,
  normalizeTransaction,
  requestRefresh,
  subscribeTransactions,
  type FcAccount,
  type StripeClient,
} from "../providers/stripe-fc.js";
import { getMeta, setMeta, type StoredAccount, type StoredTxn } from "./db.js";

const DAY = 86400;

/** Env value, treating blanks and unfilled extension placeholders ("${user_config.x}") as unset. */
export function envSetting(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v && !v.startsWith("${") ? v : undefined;
}

export function stripeConfigured(): boolean {
  return !!envSetting("STRIPE_SECRET_KEY");
}

let _client: StripeClient | null = null;
export function getStripe(): StripeClient {
  if (!_client) {
    _client = createStripeClient({
      secretKey: envSetting("STRIPE_SECRET_KEY") ?? "",
      timeoutMs: Number(process.env.STRIPE_TIMEOUT_MS) || 25_000,
    });
  }
  return _client;
}

/** test vs live data never mix: meta keys are scoped by mode. */
function mode(): "live" | "test" {
  return getStripe().livemode ? "live" : "test";
}
const customerKey = () => `stripe_customer_id:${mode()}`;
const accountsKey = () => `stripe_fc_accounts:${mode()}`;
const linkStatusKey = () => `stripe_link_status:${mode()}`;

export function linkedAccountIds(): string[] {
  try {
    const ids = JSON.parse(getMeta(accountsKey()) || "[]");
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}
function setLinkedAccountIds(ids: string[]): void {
  setMeta(accountsKey(), JSON.stringify([...new Set(ids)]));
}
export function hasStripeConnection(): boolean {
  return stripeConfigured() && linkedAccountIds().length > 0;
}
export function stripeMode(): string {
  return stripeConfigured() ? mode() : "not configured";
}

export interface LinkStatus {
  state: "waiting" | "linked" | "cancelled" | "error" | "expired";
  at: string;
  url?: string;
  accounts?: string[];
  message?: string;
}
export function getLinkStatus(): LinkStatus | null {
  try {
    return JSON.parse(getMeta(linkStatusKey()) || "null");
  } catch {
    return null;
  }
}
function setLinkStatus(s: Omit<LinkStatus, "at">): void {
  setMeta(linkStatusKey(), JSON.stringify({ ...s, at: new Date().toISOString() }));
}

// ---- Mapping to the local store ----

function toStoredAccount(a: FcAccount, now: string): StoredAccount {
  const n = normalizeAccount(a);
  return {
    external_id: `fc:${n.provider_id}`,
    name: n.name,
    institution: n.institution,
    type: n.type,
    balance: n.balance ?? 0,
    currency: n.currency,
    balance_date: n.balance_date,
    last_synced_at: now,
  };
}

export interface StripeFetchResult {
  accounts: StoredAccount[];
  txns: StoredTxn[];
  warnings: string[];
  refresh: { account: string; transactions: string | null; balance: string | null }[];
  /** Accounts found on Stripe that weren't saved locally, now added. */
  adopted: string[];
}

/**
 * Read balances (and, unless balancesOnly, transactions since `sinceEpoch`)
 * for every linked account. Also asks Stripe to refresh in the background,
 * since Stripe refreshes asynchronously: what you get now is what Stripe
 * already has; a refresh started now shows up on the next call.
 * Does not write — the caller persists.
 */
export async function fetchStripe(sinceEpoch: number, opts: { balancesOnly?: boolean } = {}): Promise<StripeFetchResult> {
  const client = getStripe();
  const now = new Date().toISOString();
  const out: StripeFetchResult = { accounts: [], txns: [], warnings: [], refresh: [], adopted: [] };

  // Pick up accounts linked on Stripe but never saved here (e.g. the link
  // tab was closed or replaced before it reported back). Stripe is the
  // source of truth for what this customer has linked.
  const adoptedIds = new Set<string>();
  const customerId = getMeta(customerKey());
  if (customerId) {
    try {
      const known = new Set(linkedAccountIds());
      const missing = (await listCustomerAccounts(client, customerId)).filter((a) => a.status === "active" && !known.has(a.id));
      for (const a of missing) {
        await subscribeTransactions(client, a.id).catch(() => undefined);
        out.adopted.push(normalizeAccount(a).name);
      }
      if (missing.length) setLinkedAccountIds([...known, ...missing.map((a) => a.id)]);
      for (const a of missing) adoptedIds.add(a.id);
    } catch (e) {
      out.warnings.push(`Could not check Stripe for other linked accounts: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const id of linkedAccountIds()) {
    let acct: FcAccount;
    try {
      acct = await getAccount(client, id);
    } catch (e) {
      out.warnings.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const stored = toStoredAccount(acct, now);
    if (acct.status !== "active") {
      out.warnings.push(`${stored.institution} · ${stored.name} is ${acct.status} — relink it with finance_link_bank.`);
      continue;
    }
    if (!acct.balance) out.warnings.push(`${stored.institution} · ${stored.name}: no balance yet (Stripe is still fetching it).`);
    else out.accounts.push(stored);

    const features: ("balance" | "transactions")[] = ["balance"];
    if (!opts.balancesOnly) features.push("transactions");
    const refreshed = await requestRefresh(client, id, features).catch(() => null);
    out.refresh.push({
      account: stored.name,
      balance: (refreshed ?? acct).balance_refresh?.status ?? null,
      transactions: (refreshed ?? acct).transaction_refresh?.status ?? null,
    });

    if (opts.balancesOnly) continue;
    // Newly found accounts get the full first-sync window, not just recent days.
    const since = adoptedIds.has(id) ? Math.min(sinceEpoch, STRIPE_INITIAL_SINCE()) : sinceEpoch;
    const txns = await listTransactions(client, id, since);
    for (const t of txns) {
      if (t.status !== "posted") continue; // pending may change; void never happened
      const n = normalizeTransaction(t);
      out.txns.push({
        id: `fc:${n.provider_id}`,
        account_id: stored.name,
        user_id: "local",
        amount: n.amount,
        description: n.description,
        raw_description: n.description,
        merchant_key: merchantKey(n.description),
        category: categorize(n.description, n.amount),
        is_recurring: false,
        txn_date: n.date,
        account: stored.name,
        institution: stored.institution,
        created_at: now,
      });
    }
  }
  return out;
}

export async function disconnectStripe(): Promise<{ disconnected: number; warnings: string[] }> {
  const client = getStripe();
  const warnings: string[] = [];
  let disconnected = 0;
  for (const id of linkedAccountIds()) {
    try {
      await disconnectAccount(client, id);
      disconnected++;
    } catch (e) {
      warnings.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  setLinkedAccountIds([]);
  return { disconnected, warnings };
}

// ---- Browser linking flow ----
// Stripe has no hosted page for Financial Connections; it runs in Stripe.js.
// So we serve one tiny page on 127.0.0.1 with a one-time token in the path,
// open it in the default browser, and finish server-side when the user is
// done. The tool call returns right away; onLinked runs the first sync.

let activeServer: Server | null = null;
const LINK_TTL_MS = 15 * 60_000;

function linkPage(publishableKey: string, clientSecret: string, token: string): string {
  const esc = (s: string) => JSON.stringify(s).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Link a bank · Finance MCP</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}
button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:0;background:#635bff;color:#fff;cursor:pointer}
#msg{margin-top:1.5rem}</style>
<script src="https://js.stripe.com/v3/"></script></head><body>
<h1>Link a bank</h1>
<p>Stripe will ask you to pick your bank and sign in. Your bank password goes to Stripe and your bank, not to Finance MCP.</p>
<button id="go">Connect with Stripe</button><p id="msg"></p>
<script>
const stripe = Stripe(${esc(publishableKey)});
const msg = document.getElementById("msg");
async function finish(outcome) {
  const r = await fetch("/${token}/complete", {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(outcome)});
  return r.json();
}
document.getElementById("go").onclick = async () => {
  msg.textContent = "Opening Stripe…";
  const res = await stripe.collectFinancialConnectionsAccounts({ clientSecret: ${esc(clientSecret)} });
  if (res.error) { msg.textContent = "Stripe error: " + res.error.message; await finish({ error: res.error.message }); return; }
  msg.textContent = "Saving…";
  const out = await finish({ ok: true });
  msg.textContent = out.ok
    ? "Linked " + out.accounts.length + " account(s): " + out.accounts.join(", ") + ". You can close this tab and go back to Claude."
    : "Nothing was linked" + (out.message ? " (" + out.message + ")" : "") + ". You can close this tab.";
};
</script></body></html>`;
}

function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", '""', url]] :
    process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsVerbatimArguments: process.platform === "win32" }).unref();
  } catch {
    /* the URL is also returned to the caller */
  }
}

/**
 * Start linking. Returns the local URL (also opened in the browser).
 * `onLinked` receives the newly linked account ids once the user finishes.
 */
export async function startStripeLink(
  onLinked: (accountIds: string[]) => Promise<string[] | void>,
  opts: { openBrowser?: boolean } = {},
): Promise<{ url: string; mode: string; expires_in_minutes: number }> {
  const publishableKey = envSetting("STRIPE_PUBLISHABLE_KEY");
  if (!publishableKey?.startsWith("pk_")) {
    throw new Error("Set the Stripe publishable key (pk_…) in the extension settings to link a bank.");
  }
  const client = getStripe();
  if (publishableKey.startsWith("pk_live_") !== client.livemode) {
    throw new Error("The publishable and secret keys are from different modes (one test, one live). Use a matching pair.");
  }

  const customerId = await ensureCustomer(client, getMeta(customerKey()), "Finance MCP (personal bank data)");
  setMeta(customerKey(), customerId);
  const session = await createLinkSession(client, customerId);

  if (activeServer) activeServer.close();
  const token = randomBytes(16).toString("hex");
  let done = false;

  const server = createServer(async (req, res) => {
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (req.method === "GET" && req.url === `/${token}`) {
      return send(200, "text/html; charset=utf-8", linkPage(publishableKey, session.client_secret, token));
    }
    if (req.method === "POST" && req.url === `/${token}/complete` && !done) {
      done = true;
      let body = "";
      for await (const chunk of req) body += chunk;
      try {
        const outcome = JSON.parse(body || "{}") as { ok?: boolean; error?: string };
        const accounts = await getSessionAccounts(client, session.id);
        if (!accounts.length) {
          setLinkStatus({ state: outcome.error ? "error" : "cancelled", message: outcome.error });
          send(200, "application/json", JSON.stringify({ ok: false, accounts: [], message: outcome.error }));
        } else {
          const ids = accounts.map((a) => a.id);
          for (const id of ids) await subscribeTransactions(client, id).catch(() => undefined);
          setLinkedAccountIds([...linkedAccountIds(), ...ids]);
          const names = accounts.map((a) => normalizeAccount(a).name);
          setLinkStatus({ state: "linked", accounts: names });
          send(200, "application/json", JSON.stringify({ ok: true, accounts: names }));
          await onLinked(ids).catch((e) =>
            setLinkStatus({ state: "linked", accounts: names, message: `First sync failed: ${e instanceof Error ? e.message : e}` }),
          );
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setLinkStatus({ state: "error", message });
        if (!res.headersSent) send(500, "application/json", JSON.stringify({ ok: false, accounts: [], message }));
      } finally {
        setTimeout(() => server.close(), 2_000);
      }
      return;
    }
    send(404, "text/plain", "Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  activeServer = server;
  server.on("close", () => {
    if (activeServer === server) activeServer = null;
  });
  const timer = setTimeout(() => {
    if (!done) setLinkStatus({ state: "expired" });
    server.close();
  }, LINK_TTL_MS);
  timer.unref();

  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/${token}`;
  setLinkStatus({ state: "waiting", url });
  if (opts.openBrowser !== false) openInBrowser(url);
  return { url, mode: mode(), expires_in_minutes: LINK_TTL_MS / 60_000 };
}

/** Default window for a first sync: Stripe returns up to ~180 days. */
export const STRIPE_INITIAL_SINCE = () => Math.floor(Date.now() / 1000) - 180 * DAY;
