# finance-mcp-server

Your personal finance tracker as an MCP server. Import a Rocket Money CSV
into a local SQLite database and ask Claude about it — spending, subscriptions,
cash flow, merchant history, debt payoff. Everything stays on your machine;
the only thing that leaves is the answer to a question you asked.

The analytics engine in `src/core/` is ported verbatim from the anke app
(pure, dependency-free TypeScript), so a future app can share the same core.

## Setup

```bash
npm install
npm run build
```

## Import your data

Export your transactions from Rocket Money (Settings → Export Data → CSV), then:

```bash
npm run import -- "C:/path/to/rocket-money-export.csv"
```

Re-running with an updated export is safe — rows dedupe by a stable hash, so
only genuinely new transactions are added. The database lives at `data/finance.db`
(override with the `FINANCE_DB_PATH` env var).

## Use it with Claude

**Claude Desktop** — add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "finance": {
      "command": "node",
      "args": ["C:/Users/marcu/Projects/Code/personal/finance-mcp-server/dist/index.js"],
      "env": { "FINANCE_DB_PATH": "C:/Users/marcu/Projects/Code/personal/finance-mcp-server/data/finance.db" }
    }
  }
}
```

**Claude Code** — `claude mcp add finance -- node C:/Users/marcu/Projects/Code/personal/finance-mcp-server/dist/index.js`

Then ask things like:
- "What did I spend on gas last quarter?"
- "List my subscriptions and flag any price hikes."
- "How much have I paid Amazon over the last year?"
- "Forecast my cash flow for the next 30 days starting from $1,200."
- "Given these balances and APRs, avalanche vs snowball — which saves more?"

## Tools

| Tool | What it does |
|---|---|
| `finance_import_csv` | Import a Rocket Money CSV (idempotent) |
| `finance_data_overview` | Count, date span, per-category totals |
| `finance_search_transactions` | Filter by date/category/merchant/amount/flow |
| `finance_spending_by_category` | Inflow/outflow by category over a range |
| `finance_list_subscriptions` | Recurring charges + price-hike flags |
| `finance_cash_flow_forecast` | N-day projection with low-point warning |
| `finance_merchant_history` | Every charge from a merchant + summary |
| `finance_debt_payoff_plan` | Avalanche/snowball simulation |

## Privacy

`data/` and all `*.csv` files are gitignored. Real transaction history is never
committed and never sent anywhere except when you ask Claude a question that
requires reading it.
