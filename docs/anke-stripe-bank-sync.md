# Plan: move anke's bank sync to Stripe Financial Connections

Status: plan only, not started. Finance MCP moved first (v0.2.0) so the Stripe
code is proven before it touches anke.

## What anke has today

`supabase/functions/simplefin-sync` and `supabase/functions/teller-sync`.
SimpleFIN takes `{ action: "claim" | "sync" | "disconnect" }`, keeps the access
URL in `simplefin_connections` (deny-all RLS, service role only), and writes
`external_accounts` / `external_transactions`, pulling about 120 days.

## What carries over unchanged

`src/providers/stripe-fc.ts` from this repo. It uses only `fetch`,
`URLSearchParams` and `AbortController`, imports nothing, and has no storage,
so it runs in Deno as-is. Copy it to `supabase/functions/_shared/stripe-fc.ts`.
It covers the customer, the linking session, the session's accounts,
subscribe, refresh, list transactions with paging, disconnect, and
normalization (cents to dollars, credit balances as an amount owed, account
types).

## What anke needs that the MCP didn't

| Piece | Finance MCP (one user, local) | anke (many users, server) |
|---|---|---|
| Stripe account | Marcus's personal account | A TPH account. A second account under the same login keeps it apart from the onramp account under review |
| Who owns the accounts | One Customer | One Customer per anke user, `stripe_customer_id` on the profile |
| Linking UI | Local page served on 127.0.0.1 | Web: `@stripe/stripe-js` `collectFinancialConnectionsAccounts`. Android/iOS: Stripe's Financial Connections SDK (the app already ships Stripe's SDK for the onramp) |
| Keys | Extension settings | Supabase secrets; the publishable key in app config |
| Keeping data fresh | `finance_sync` on demand | Webhook `financial_connections.account.refreshed_transactions`, then list with `transaction_refresh[after]` (store the last refresh id per account) |
| Storage | SQLite | Existing `external_accounts` / `external_transactions`, with `provider = 'stripe'` and ids `fc:fca_…` / `fc:fctxn_…` |

## Steps (when it's time)

1. Turn on Financial Connections (balances + transactions) on the TPH
   account. Register for live data and confirm pricing. Stripe may ask about
   the use case. Anke's privacy policy and Terms need to cover bank data.
2. Add a migration: `profiles.stripe_customer_id`, plus a
   `stripe_fc_accounts` table (user, fca id, last transaction refresh id,
   status) with service-role-only RLS, like `simplefin_connections`.
3. Add a new edge function `stripe-fc-sync` with the same action shape as
   `simplefin-sync` so the app code barely changes:
   `{ action: "session" }` returns a client_secret,
   `{ action: "complete", sessionId }` saves the accounts and subscribes,
   `sync`, and `disconnect`.
4. Add a new edge function `stripe-fc-webhook` that verifies the signature
   and pulls new transactions on `refreshed_transactions`. It also handles
   `deactivated` and `disconnected`.
5. App: swap the SimpleFIN/Teller link buttons for the Stripe one, behind a
   flag. Do the web first, as with the onramp, then Android.
6. Run both sources side by side for a cycle and compare totals. Then retire
   `simplefin-sync` and `teller-sync`, and drop their tables after an export.

## Open questions for Marcus

- Should existing SimpleFIN/Teller users be asked to relink? Account ids
  can't be mapped across providers.
- Should transaction history before the Stripe link be kept? The MCP keeps
  it and dedupes by date + amount + description. Anke could do the same.
