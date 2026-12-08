# Finance Planner

A forecast workbook, CFO pack and decision inbox for a residential aged-care group, built on Databricks.
It runs on generated sample data for a fictional five-home operator (Ridgeline Care).

- **Workbook**: the FY27 forecast as a spreadsheet (Assumptions, one tab per home, Consolidated, Versions). Every
  formula traces back to the governed driver model in Unity Catalog, and a check confirms the sheet matches it.
- **Assistant**: works inside the workbook. It reads cells, explains variances, asks Genie, and suggests changes as
  tracked suggestions you accept or reject.
- **Pack**: monthly CFO pack with drafted commentary.
- **Inbox**: overnight checks raise decision cards with options, guardrail checks (care minutes, liquidity) and
  draft actions.

## Deploy

Needs the Databricks CLI 1.20 or later, authenticated to your workspace.

```bash
databricks bundle deploy
databricks bundle run setup
```

Setup takes about 10 minutes and prints the app URL at the end.

It creates:

| Resource | Name |
|---|---|
| Serverless SQL warehouse (2X-Small, 10 min auto-stop) | Finance Planner |
| Lakebase Postgres project (0.5 to 2 CU, suspends after 5 min) | finance-planner |
| Unity Catalog schema with the finance data, driver model views and metric view | `finance_planner.finance_planner`, or `<default catalog>.finance_planner` if you can't create catalogs |
| Genie space over that schema | Ridgeline Finance Q&A |
| Databricks App | finance-planner |

To use a specific catalog: `databricks bundle run setup --params catalog=<name>`.

The assistant uses the first Claude model the workspace can call: Sonnet 5.5, Sonnet 5, Opus 5.5, then Haiku 5.5.

## Reset

Run setup again. It rebuilds the data and returns the workbook, pack and inbox to their opening state.

## Remove

```bash
databricks bundle destroy
```

This deletes the app, warehouse, Lakebase project and setup job. The Unity Catalog schema and the Genie space stay;
drop them by hand if you don't need them.

## Layout

```
databricks.yml    bundle: warehouse, Lakebase project, app, setup job
setup/            setup job: data and driver model (build.py), Lakebase planner schema, grants, app deploy
app/              the deployable app (prebuilt from app-src)
app-src/          app source; see app-src/README.md to change and rebuild it
```

## How the data flows

- Actuals, budget and drivers live in Delta. SQL views compute the P&L, balance sheet and cash flow per scenario,
  and a metric view serves Genie.
- Edits, versions, approvals, comments and the inbox live in Lakebase (schema `planner`). Each save is mirrored back
  to the Delta write-back tables, so Genie and the SQL model see the same numbers as the workbook.
- The app's service principal reads the schema, writes the three write-back tables, and runs the Genie space.
