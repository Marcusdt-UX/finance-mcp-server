// ============================================
// Local HUD — glanceable finance dashboard
// ============================================
// A tiny localhost server that reads finance.db fresh on every load and
// renders a self-contained dashboard (no external calls, no CDN — your
// data never leaves the machine). Start with: npm run hud
//
// Forms (per the data-viz method): net worth = hero stat; accounts =
// rows; spending-by-category = single-hue magnitude bars (self-labeled,
// so no categorical palette); subscriptions = list with reserved status
// badges for price hikes; cash flow = sparkline + low-point marker.

import { createServer } from "node:http";
import {
  dataSpan,
  getAccounts,
  categoryTotals,
  allTransactions,
  getMeta,
} from "../store/db.js";
import { detectSubscriptions, subscriptionTotals } from "../core/subscriptions.js";
import { detectRecurringExternal } from "../core/planner.js";
import { buildCashFlowProjection } from "../core/cashflow-calendar.js";

const PORT = Number(process.env.HUD_PORT ?? 4321);

// ---- palette (dark HUD; ink tokens for text, one accent, reserved status) ----
const C = {
  bg: "#0f1420", card: "#182031", border: "#26324a",
  ink: "#e8edf6", sub: "#9fb0c9", muted: "#6b7c99",
  accent: "#5cc8b8", gold: "#e5a63d",
  good: "#3fb950", warn: "#d29922", bad: "#f85149",
};

const fmt = (n: number) =>
  (n < 0 ? "-$" : "$") +
  Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

function monthStart(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}

const NON_SPEND = new Set(["income", "transfers"]);

function sparkline(values: number[], w = 640, h = 90): string {
  if (values.length < 2) return "";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const x = (i: number) => (i / (values.length - 1)) * w;
  const y = (v: number) => h - ((v - min) / span) * (h - 8) - 4;
  const pts = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  const line = `M${pts.join(" L")}`;
  const area = `${line} L${w},${h} L0,${h} Z`;
  // low point marker
  const lowIdx = values.indexOf(min);
  const cx = x(lowIdx).toFixed(1);
  const cy = y(min).toFixed(1);
  const lowColor = min < 0 ? C.bad : min < max * 0.15 ? C.warn : C.accent;
  const zeroY = min < 0 && max > 0 ? y(0).toFixed(1) : null;
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none" role="img" aria-label="30-day projected balance">
    <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${C.accent}" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="${C.accent}" stop-opacity="0"/>
    </linearGradient></defs>
    ${zeroY ? `<line x1="0" y1="${zeroY}" x2="${w}" y2="${zeroY}" stroke="${C.bad}" stroke-dasharray="3 4" stroke-width="1" opacity="0.6"/>` : ""}
    <path d="${area}" fill="url(#g)"/>
    <path d="${line}" fill="none" stroke="${C.accent}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${cx}" cy="${cy}" r="4.5" fill="${lowColor}" stroke="${C.bg}" stroke-width="2"/>
  </svg>`;
}

function bar(label: string, value: number, max: number): string {
  const pct = max > 0 ? Math.max(2, (value / max) * 100) : 0;
  return `<div class="row">
    <div class="rlabel">${esc(label)}</div>
    <div class="track"><div class="fill" style="width:${pct.toFixed(1)}%"></div></div>
    <div class="rval">${fmt(value)}</div>
  </div>`;
}

function render(): string {
  const span = dataSpan();
  if (span.count === 0) {
    return page(`<div class="empty">No data yet. Import a CSV or link your bank, then refresh.</div>`);
  }

  const accts = getAccounts();
  const assets = accts.filter((a) => !["credit", "loan"].includes(a.type)).reduce((s, a) => s + a.balance, 0);
  const liabilities = accts.filter((a) => ["credit", "loan"].includes(a.type)).reduce((s, a) => s + a.balance, 0);
  const netWorth = assets - liabilities;
  const liquid = accts.filter((a) => ["checking", "savings"].includes(a.type)).reduce((s, a) => s + a.balance, 0);

  // This month's spending by category (exclude income + transfers)
  const cats = categoryTotals({ from: monthStart() })
    .filter((c) => !NON_SPEND.has(c.category) && c.outflow > 0)
    .sort((a, b) => b.outflow - a.outflow);
  const spendMax = cats.length ? cats[0].outflow : 0;
  const spendTotal = cats.reduce((s, c) => s + c.outflow, 0);

  // Subscriptions
  const txns = allTransactions();
  const subs = detectSubscriptions(txns).sort((a, b) => b.monthlyCost - a.monthlyCost);
  const subTotals = subscriptionTotals(subs);

  // 30-day cash flow
  const proj = buildCashFlowProjection({
    upcoming: detectRecurringExternal(txns),
    externalTxs: txns,
    startingBalance: liquid,
    windowDays: 30,
  });
  const balances = proj.days.map((d) => d.runningBalance);
  const lowColor = proj.lowestBalance < 0 ? C.bad : C.warn;

  const nwColor = netWorth >= 0 ? C.good : C.bad;

  const accountRows = accts.length
    ? accts
        .map((a) => {
          const owed = ["credit", "loan"].includes(a.type) && a.balance > 0;
          return `<div class="acct">
            <div><div class="aname">${esc(a.name)}</div><div class="ainst">${esc(a.institution)} · ${a.type}</div></div>
            <div class="abal" style="color:${owed ? C.bad : C.ink}">${owed ? "-" : ""}${fmt(a.balance)}</div>
          </div>`;
        })
        .join("")
    : `<div class="muted">No linked accounts — run <code>npm run link</code>.</div>`;

  const subRows = subs.slice(0, 10).map((s) => {
    const hike = s.priceHike
      ? `<span class="badge warn">▲ +${fmt(s.priceHike.increase)} (${s.priceHike.increasePct.toFixed(0)}%)</span>`
      : "";
    return `<div class="sub">
      <div class="sname">${esc(s.label)} ${hike}</div>
      <div class="sval">${fmt(s.monthlyCost)}<span class="per">/mo</span></div>
    </div>`;
  }).join("");

  const body = `
  <header>
    <div class="brand">Finance HUD</div>
    <div class="asof">${span.count.toLocaleString()} txns · ${span.min} → ${span.max} · refreshed ${new Date().toLocaleTimeString()}</div>
  </header>

  <section class="hero">
    <div class="hlabel">Net worth</div>
    <div class="hval" style="color:${nwColor}">${fmt(netWorth)}</div>
    <div class="hsplit">
      <span>Assets <b style="color:${C.ink}">${fmt(assets)}</b></span>
      <span>Liabilities <b style="color:${C.bad}">${fmt(liabilities)}</b></span>
    </div>
  </section>

  <div class="grid">
    <div class="card">
      <h2>Accounts</h2>
      ${accountRows}
    </div>

    <div class="card">
      <h2>This month's spending <span class="h2sub">${fmt(spendTotal)}</span></h2>
      ${cats.length ? cats.map((c) => bar(c.category, c.outflow, spendMax)).join("") : `<div class="muted">No spending yet this month.</div>`}
    </div>

    <div class="card">
      <h2>Subscriptions <span class="h2sub">${fmt(subTotals.monthly)}/mo · ${subTotals.count}${subTotals.hikes ? ` · ${subTotals.hikes} hikes` : ""}</span></h2>
      ${subRows || `<div class="muted">None detected.</div>`}
    </div>

    <div class="card wide">
      <h2>30-day cash flow <span class="h2sub">from ${fmt(liquid)} liquid</span></h2>
      ${sparkline(balances)}
      <div class="cfnote">
        Lowest projected: <b style="color:${lowColor}">${fmt(proj.lowestBalance)}</b> on ${proj.lowestBalanceDate || "—"}
        · in ${fmt(proj.totalIn)} / out ${fmt(proj.totalOut)}
      </div>
    </div>
  </div>
  <footer>Local · reads finance.db on each load · nothing leaves this machine</footer>`;

  return page(body);
}

function page(inner: string): string {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Finance HUD</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: ${C.bg}; color: ${C.ink}; font: 15px/1.5 -apple-system, "Segoe UI", Roboto, sans-serif; padding: 24px; max-width: 1100px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
  .brand { font-size: 20px; font-weight: 800; letter-spacing: .3px; }
  .asof { color: ${C.muted}; font-size: 12px; }
  .hero { background: ${C.card}; border: 1px solid ${C.border}; border-radius: 16px; padding: 22px 24px; margin-bottom: 16px; }
  .hlabel { color: ${C.sub}; font-size: 13px; text-transform: uppercase; letter-spacing: .6px; }
  .hval { font-size: 44px; font-weight: 800; margin: 4px 0 8px; }
  .hsplit { display: flex; gap: 24px; color: ${C.sub}; font-size: 14px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .card { background: ${C.card}; border: 1px solid ${C.border}; border-radius: 16px; padding: 18px 20px; }
  .card.wide { grid-column: 1 / -1; }
  h2 { font-size: 14px; font-weight: 700; color: ${C.ink}; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: baseline; }
  .h2sub { color: ${C.sub}; font-weight: 500; font-size: 12px; }
  .acct { display: flex; justify-content: space-between; align-items: center; padding: 8px 0; border-bottom: 1px solid ${C.border}; }
  .acct:last-child { border-bottom: 0; }
  .aname { font-weight: 600; } .ainst { color: ${C.muted}; font-size: 12px; }
  .abal { font-variant-numeric: tabular-nums; font-weight: 700; }
  .row { display: grid; grid-template-columns: 96px 1fr auto; align-items: center; gap: 10px; padding: 5px 0; }
  .rlabel { color: ${C.sub}; font-size: 12px; text-transform: capitalize; }
  .track { background: ${C.bg}; border-radius: 5px; height: 10px; overflow: hidden; }
  .fill { background: ${C.accent}; height: 100%; border-radius: 5px; }
  .rval { font-variant-numeric: tabular-nums; font-size: 13px; color: ${C.ink}; }
  .sub { display: flex; justify-content: space-between; align-items: center; padding: 7px 0; border-bottom: 1px solid ${C.border}; }
  .sub:last-child { border-bottom: 0; }
  .sname { font-size: 14px; } .sval { font-variant-numeric: tabular-nums; font-weight: 600; } .per { color: ${C.muted}; font-weight: 400; font-size: 12px; }
  .badge { font-size: 11px; padding: 1px 7px; border-radius: 999px; margin-left: 6px; white-space: nowrap; }
  .badge.warn { background: rgba(210,153,34,.18); color: ${C.warn}; }
  .cfnote { color: ${C.sub}; font-size: 13px; margin-top: 10px; }
  .muted { color: ${C.muted}; font-size: 13px; } code { background: ${C.bg}; padding: 1px 6px; border-radius: 5px; }
  footer { color: ${C.muted}; font-size: 11px; text-align: center; margin-top: 20px; }
  .empty { text-align: center; color: ${C.sub}; padding: 60px; }
  @media (max-width: 720px) { .grid { grid-template-columns: 1fr; } .hval { font-size: 36px; } }
</style></head><body>${inner}
<script>setTimeout(function(){location.reload()}, 120000);</script>
</body></html>`;
}

const server = createServer((req, res) => {
  if (req.url === "/favicon.ico") { res.writeHead(204).end(); return; }
  try {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(render());
  } catch (e) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end(`HUD error: ${e instanceof Error ? e.message : String(e)}`);
  }
});

server.listen(PORT, () => {
  console.error(`Finance HUD → http://localhost:${PORT}  (reads ${getMeta("last_import_at") ? "" : ""}finance.db live; Ctrl+C to stop)`);
});
