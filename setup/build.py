#!/usr/bin/env python3
"""
Finance planner data build (generated sample finance data + driver model + Genie space).

Run by setup.py (the bundle's setup job). To iterate locally:
    uv run --no-project --with databricks-sdk python setup/build.py --profile <profile> \
        --catalog <catalog> --schema finance_planner --warehouse_id <id> --step all

Every SQL statement runs on the serverless SQL warehouse through the Statement Execution API,
so local runs and job runs execute exactly the same SQL (and ai_forecast, which needs a
Pro/Serverless warehouse, works in both).

Idempotent: everything is CREATE OR REPLACE. Re-running resets the write-back tables to the
seeded Base / Upside / Downside state.

Steps
  model     schema, dims, generated actuals + budget + plan drivers, write-back tables, views, metric view
  extras    guardrail targets, group parameters, leading indicators + enquiry sources (agents)
  forecast  fact_forecast_ai via ai_forecast (fallback: seasonal-naive x trailing growth)
  checks    row counts, balance-sheet assertion (fails the job), view timings
  genie     create or update the Genie Agent "Ridgeline Finance Q&A", store id in app_config
  all       model -> extras -> forecast -> checks -> genie
"""
import argparse
import hashlib
import json
import sys
import time
import uuid

from databricks.sdk import WorkspaceClient
from databricks.sdk.service.sql import StatementState

# ----------------------------------------------------------------------------------------------
# Calendar + model constants (also documented in data/README.md)
# ----------------------------------------------------------------------------------------------
ACTUAL_START = "2023-07-01"
ACTUAL_END = "2026-10-01"      # last actual month (40 months of actuals)
HORIZON_START = "2026-11-01"
HORIZON_END = "2028-06-01"     # end of FY28
BUDGET_FY = 2027               # FY27 approved budget

LOAN0 = 48_000_000             # group loan at 30 Jun 2023, allocated to homes by bed share
PPE_PER_BED = 650_000          # opening PP&E per bed (land + buildings)
BUILDING_SHARE = 0.4           # depreciable buildings share of opening PP&E (30 years); land not depreciated
CASH_PER_BED = 32_000          # opening cash per bed
RAD_BOOK_FACTOR = 0.95         # opening RAD book = 95% of (residents x RAD share x avg RAD)
SUPPLEMENT_PD = 60.5           # FY24 accommodation supplement per supported-resident day, +2.5% p.a.

GENIE_TITLE = "Ridgeline Finance Q&A"

RES_DRIVERS = [
    "occupancy_pct", "anacc_rate_pd", "bdf_rate_pd", "dap_share_pct", "dap_rate_pd",
    "addl_services_pd", "care_minutes_prd", "wage_rate_ph", "oncost_pct", "agency_share_pct",
    "agency_premium_pct", "catering_pd", "property_fixed_pm", "rad_share_pct", "avg_rad",
    "resident_turnover_pct_pm", "debtor_days", "creditor_days", "capex_pm",
]
GROUP_DRIVERS = ["admin_fixed_pm", "loan_repay_pm", "interest_rate_pct"]

# (driver_id, driver_name, unit, level, min, max, step, sort)
DIM_DRIVER = [
    ("occupancy_pct", "Occupancy", "%", "residence", 70, 100, 0.5),
    ("anacc_rate_pd", "AN-ACC care funding per occupied bed day", "A$/OBD", "residence", 200, 400, 1),
    ("bdf_rate_pd", "Basic daily fee", "A$/OBD", "residence", 50, 80, 0.25),
    ("dap_share_pct", "Residents paying a DAP", "%", "residence", 0, 100, 1),
    ("dap_rate_pd", "Average DAP per paying resident day", "A$/day", "residence", 50, 300, 1),
    ("addl_services_pd", "Additional services per occupied bed day", "A$/OBD", "residence", 0, 100, 1),
    ("care_minutes_prd", "Care minutes per resident day", "min", "residence", 150, 300, 1),
    ("wage_rate_ph", "Average care wage rate", "A$/h", "residence", 30, 70, 0.25),
    ("oncost_pct", "Wage on-costs (super, leave, WC)", "%", "residence", 10, 40, 0.5),
    ("agency_share_pct", "Agency share of care hours", "%", "residence", 0, 40, 0.5),
    ("agency_premium_pct", "Agency premium over employed cost", "%", "residence", 0, 150, 1),
    ("catering_pd", "Catering, cleaning & consumables per occupied bed day", "A$/OBD", "residence", 30, 100, 0.5),
    ("property_fixed_pm", "Property & utilities (fixed)", "A$/month", "residence", 0, 400000, 1000),
    ("admin_fixed_pm", "Admin & corporate (group, allocated by beds)", "A$/month", "group", 300000, 1000000, 5000),
    ("rad_share_pct", "Residents paying by RAD", "%", "residence", 0, 100, 1),
    ("avg_rad", "Average RAD for new admissions", "A$", "residence", 300000, 2000000, 10000),
    ("resident_turnover_pct_pm", "Resident turnover (departures per month)", "%/month", "residence", 0, 10, 0.1),
    ("debtor_days", "Debtor days", "days", "residence", 0, 60, 1),
    ("creditor_days", "Creditor days", "days", "residence", 0, 90, 1),
    ("capex_pm", "Capex", "A$/month", "residence", 0, 3000000, 5000),
    ("loan_repay_pm", "Loan repayments (group)", "A$/month", "group", 0, 1500000, 5000),
    ("interest_rate_pct", "Interest rate (group)", "%", "group", 0, 15, 0.05),
]

# (account_id, account_name, statement, section, line_order, sign)
# Amount convention: PL revenue and expense lines are positive magnitudes; sign = +1 revenue,
# -1 expense, so contribution to EBITDA/NPBT = sign * amount. Section 'Subtotal' rows are
# computed in the views - never sum them together with posting lines.
# BS amounts are positive balances (sign +1 asset, -1 liability/equity). CF amounts are signed
# cash flows (+ inflow, - outflow); section 'Memo' rows are detail of CF_RAD_NET.
DIM_ACCOUNT = [
    ("REV_ANACC", "Care funding (AN-ACC)", "PL", "Revenue", 10, 1),
    ("REV_BDF", "Basic daily fee", "PL", "Revenue", 20, 1),
    ("REV_DAP", "Accommodation (DAP)", "PL", "Revenue", 30, 1),
    ("REV_ADDL", "Additional services", "PL", "Revenue", 40, 1),
    ("REV_OTHER", "Other income", "PL", "Revenue", 50, 1),
    ("EXP_CARE_WAGES", "Care wages", "PL", "Expenses", 110, -1),
    ("EXP_AGENCY", "Agency premium", "PL", "Expenses", 120, -1),
    ("EXP_CATERING", "Catering & consumables", "PL", "Expenses", 130, -1),
    ("EXP_PROPERTY", "Property & utilities", "PL", "Expenses", 140, -1),
    ("EXP_ADMIN", "Admin & corporate", "PL", "Expenses", 150, -1),
    ("EBITDA", "EBITDA", "PL", "Subtotal", 200, 1),
    ("DEP", "Depreciation", "PL", "Below EBITDA", 210, -1),
    ("INT", "Interest", "PL", "Below EBITDA", 220, -1),
    ("NPBT", "NPBT", "PL", "Subtotal", 300, 1),
    ("BS_CASH", "Cash", "BS", "Assets", 10, 1),
    ("BS_REC", "Receivables", "BS", "Assets", 20, 1),
    ("BS_PPE", "Property, plant & equipment", "BS", "Assets", 30, 1),
    ("BS_TOTAL_ASSETS", "Total assets", "BS", "Subtotal", 40, 1),
    ("BS_RAD", "RAD liability", "BS", "Liabilities", 50, -1),
    ("BS_PAY", "Payables", "BS", "Liabilities", 60, -1),
    ("BS_LOAN", "Loan", "BS", "Liabilities", 70, -1),
    ("BS_TOTAL_LIAB", "Total liabilities", "BS", "Subtotal", 80, -1),
    ("BS_EQUITY", "Equity", "BS", "Equity", 90, -1),
    ("BS_TOTAL_LIAB_EQUITY", "Total liabilities & equity", "BS", "Subtotal", 100, -1),
    ("CF_OPENING_CASH", "Opening cash", "CF", "Balance", 5, 1),
    ("CF_OPERATING", "Operating cash flow", "CF", "Flows", 10, 1),
    ("CF_RAD_NET", "RAD net inflow", "CF", "Flows", 20, 1),
    ("CF_RAD_IN", "RAD received (admissions)", "CF", "Memo", 21, 1),
    ("CF_RAD_OUT", "RAD refunded (departures)", "CF", "Memo", 22, 1),
    ("CF_CAPEX", "Capex", "CF", "Flows", 30, 1),
    ("CF_LOAN_REPAY", "Loan repayments", "CF", "Flows", 40, 1),
    ("CF_NET_CHANGE", "Net change in cash", "CF", "Subtotal", 50, 1),
    ("CF_CLOSING_CASH", "Closing cash", "CF", "Balance", 60, 1),
]

# Homes. Generation parameters live in gen_residence_params.
# residence_id, name, suburb, beds, opened, sort,
# occ_base, casemix, dap_rate0, addl0, avg_rad0, rad_share, dap_share, prop_per_bed0,
# catering_adj, debtor_days, creditor_days, capex_per_bed, turnover_base, agency_base
RESIDENCES = [
    ("LGV", "Laurel Grove", "Laurel Grove", 96, "2009-03-01", 1,
     94.8, 1.02, 165, 34, 1_050_000, 46, 30, 1500, 4, 13, 30, 190, 2.7, 4.0),
    ("CRP", "Coral Pines", "Coral Bay", 120, "2004-08-01", 2,
     93.0, 1.00, 112, 22, 720_000, 40, 36, 1390, 0, 16, 28, 210, 3.1, 5.0),
    ("KLG", "Kestrel Gardens", "Kestrel", 84, "2012-05-01", 3,
     94.0, 1.03, 155, 30, 980_000, 44, 32, 1450, 2, 14, 31, 200, 2.8, 4.5),
    ("SLB", "Saltbush Bay", "Saltbush", 64, "2016-10-01", 4,
     95.5, 1.01, 172, 38, 1_100_000, 48, 30, 1560, 4, 12, 29, 180, 2.6, 3.5),
    ("NBR", "Northbrook", "Northbrook", 108, "2019-02-01", 5,
     90.0, 0.99, 150, 28, 950_000, 42, 33, 1430, 1, 15, 30, 170, 3.0, 5.5),
]


# ----------------------------------------------------------------------------------------------
# SQL execution helpers
# ----------------------------------------------------------------------------------------------
class Runner:
    def __init__(self, w: WorkspaceClient, warehouse_id: str, verbose: bool = True):
        self.w, self.wh, self.verbose = w, warehouse_id, verbose

    def sql(self, statement: str, label: str = "", fetch: bool = False):
        """Run one statement on the warehouse; return (rows, seconds). Raises on failure."""
        t0 = time.time()
        resp = self.w.statement_execution.execute_statement(
            statement=statement, warehouse_id=self.wh, wait_timeout="50s",
            on_wait_timeout=None,
        )
        sid = resp.statement_id
        while resp.status.state in (StatementState.PENDING, StatementState.RUNNING):
            time.sleep(1)
            resp = self.w.statement_execution.get_statement(sid)
            if time.time() - t0 > 600:  # stuck threshold: no statement here should take 10 min
                self.w.statement_execution.cancel_execution(sid)
                raise RuntimeError(f"statement {label} exceeded 600 s - cancelled")
        secs = time.time() - t0
        if resp.status.state != StatementState.SUCCEEDED:
            err = resp.status.error.message if resp.status.error else resp.status.state
            raise RuntimeError(f"[{label}] failed: {err}\n--- SQL ---\n{statement[:3000]}")
        rows = []
        if fetch and resp.result and resp.result.data_array:
            rows = resp.result.data_array
            # follow additional chunks if any (results here are small)
            nxt = resp.result.next_chunk_index
            while nxt is not None:
                chunk = self.w.statement_execution.get_statement_result_chunk_n(sid, nxt)
                rows += chunk.data_array or []
                nxt = chunk.next_chunk_index
        if self.verbose:
            print(f"  ok {secs:6.2f}s  {label}", flush=True)
        return rows, secs


def lit(v):
    """SQL literal for VALUES lists."""
    if v is None:
        return "NULL"
    if isinstance(v, str):
        if len(v) == 10 and v[4] == "-" and v[7] == "-":
            return f"DATE'{v}'"
        return "'" + v.replace("'", "''") + "'"
    return repr(v)


def values(rows):
    return ",\n  ".join("(" + ", ".join(lit(x) for x in r) + ")" for r in rows)


def noise(tag: str, key: str = "residence_id, '|', CAST(month AS STRING)") -> str:
    """Deterministic uniform noise in [-1, 1] from an md5 of (key, tag). Same input -> same value."""
    return (f"((CAST(conv(substr(md5(concat({key}, '|{tag}')), 1, 8), 16, 10) AS DOUBLE)"
            f" / 4294967295.0) * 2.0 - 1.0)")


# ----------------------------------------------------------------------------------------------
# Model SQL fragments (written once, reused for actuals generation, budget and live scenarios)
# ----------------------------------------------------------------------------------------------
def wide_sql(fq: str, long_src: str) -> str:
    """Pivot a long driver relation (scenario_id, month, residence_id, driver_id, value; group
    drivers on residence_id 'ALL') into one row per scenario x month x residence, and add the
    cumulative columns the P&L needs (capex for depreciation, repayments for interest)."""
    res_cols = ",\n      ".join(
        f"MAX(CASE WHEN l.driver_id = '{d}' THEN l.value END) AS {d}" for d in RES_DRIVERS)
    grp_cols = ",\n      ".join(
        f"MAX(CASE WHEN l.driver_id = '{d}' THEN l.value END) AS {d}" for d in GROUP_DRIVERS)
    return f"""
  WITH l AS ({long_src}),
  r AS (
    SELECT l.scenario_id, l.month, l.residence_id,
      {res_cols}
    FROM l WHERE l.residence_id <> 'ALL'
    GROUP BY l.scenario_id, l.month, l.residence_id),
  g AS (
    SELECT l.scenario_id, l.month,
      {grp_cols}
    FROM l WHERE l.residence_id = 'ALL'
    GROUP BY l.scenario_id, l.month),
  j AS (
    SELECT r.*, g.admin_fixed_pm, g.loan_repay_pm, g.interest_rate_pct,
      m.days, m.fy_year, m.fy, m.is_actual, d.beds,
      CAST(d.beds AS DOUBLE) / tb.total_beds AS bed_share
    FROM r
    JOIN g ON g.scenario_id = r.scenario_id AND g.month = r.month
    JOIN {fq}.dim_month m ON m.month = r.month
    JOIN {fq}.dim_residence d ON d.residence_id = r.residence_id
    CROSS JOIN (SELECT SUM(beds) AS total_beds FROM {fq}.dim_residence) tb)
  SELECT j.*,
    SUM(j.capex_pm) OVER (PARTITION BY j.scenario_id, j.residence_id ORDER BY j.month
                          ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_capex,
    COALESCE(SUM(j.loan_repay_pm * j.bed_share) OVER (PARTITION BY j.scenario_id, j.residence_id ORDER BY j.month
                          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS cum_repay_prev
  FROM j"""


# P&L line formulas, written once. Every expression reads a row that has the drivers plus
#   obd          occupied bed days = beds x occupancy x days
#   care_hours   obd x care minutes / 60
#   emp_cost_ph  wage x (1 + on-cost)
#   cum_capex    capex since Jul 2023 incl. this month
#   loan_open    loan balance at the start of the month (before this month's repayment)
PL_ACCOUNTS = ["REV_ANACC", "REV_BDF", "REV_DAP", "REV_ADDL", "REV_OTHER", "EXP_CARE_WAGES",
               "EXP_AGENCY", "EXP_CATERING", "EXP_PROPERTY", "EXP_ADMIN", "DEP", "INT"]
PL_EXPR = {
    "REV_ANACC": "{x}.obd * {x}.anacc_rate_pd",
    "REV_BDF": "{x}.obd * {x}.bdf_rate_pd",
    "REV_DAP": "{x}.obd * {x}.dap_share_pct / 100.0 * {x}.dap_rate_pd",
    "REV_ADDL": "{x}.obd * {x}.addl_services_pd",
    # accommodation supplement for supported residents (neither RAD nor DAP payers)
    "REV_OTHER": ("{x}.obd * greatest(0.0, 100.0 - {x}.rad_share_pct - {x}.dap_share_pct) / 100.0"
                  f" * {SUPPLEMENT_PD} * pow(1.025, {{x}}.fy_year - 2024)"),
    # every care hour at employed cost; the agency premium line carries only the excess
    "EXP_CARE_WAGES": "{x}.care_hours * {x}.emp_cost_ph",
    "EXP_AGENCY": "{x}.care_hours * {x}.agency_share_pct / 100.0 * {x}.emp_cost_ph * {x}.agency_premium_pct / 100.0",
    "EXP_CATERING": "{x}.obd * {x}.catering_pd",
    "EXP_PROPERTY": "{x}.property_fixed_pm",
    "EXP_ADMIN": "{x}.admin_fixed_pm * {x}.bed_share",
    # buildings share of opening PP&E over 30 years + capex over 10 years
    "DEP": f"{{x}}.beds * {PPE_PER_BED} * {BUILDING_SHARE} / 360.0 + {{x}}.cum_capex / 120.0",
    "INT": "{x}.loan_open * {x}.interest_rate_pct / 100.0 / 12.0",
}


def pl_expr(acct: str, x: str = "x") -> str:
    return "CAST(" + PL_EXPR[acct].replace("{x}", x) + " AS DOUBLE)"


def pl_lines_sql(wide_src: str) -> str:
    """Driver model as long P&L posting lines (used to generate actual + budget GL).
    Input: wide_sql() output. Output: scenario_id, month, residence_id, account_id, amount."""
    args = ",\n    ".join(f"'{a}', {pl_expr(a)}" for a in PL_ACCOUNTS)
    return f"""
  SELECT x.scenario_id, x.month, x.residence_id, st.account_id, st.amount
  FROM (
    SELECT y.*,
      y.obd * y.care_minutes_prd / 60.0 AS care_hours,
      y.wage_rate_ph * (1 + y.oncost_pct / 100.0) AS emp_cost_ph,
      {LOAN0} * y.bed_share - y.cum_repay_prev AS loan_open
    FROM (SELECT w.*, w.beds * w.occupancy_pct / 100.0 * w.days AS obd FROM ({wide_src}) w) y
  ) x
  LATERAL VIEW stack({len(PL_ACCOUNTS)},
    {args}
  ) st AS account_id, amount"""


def pivot_sql(fq: str, long_src: str) -> str:
    """Long drivers (month, residence_id, driver_id, value; group drivers on 'ALL') -> one row
    per month x home with every driver as a column, plus calendar and bed share."""
    res_cols = ",\n      ".join(f"MAX(CASE WHEN l.driver_id = '{d}' THEN l.value END) AS {d}" for d in RES_DRIVERS)
    grp_cols = ",\n      ".join(f"MAX(CASE WHEN l.driver_id = '{d}' THEN l.value END) AS {d}" for d in GROUP_DRIVERS)
    return f"""
  SELECT r.*, {', '.join('g.' + d for d in GROUP_DRIVERS)},
    m.days, m.fy_year, d.beds, CAST(d.beds AS DOUBLE) / tb.total_beds AS bed_share
  FROM (SELECT l.month, l.residence_id,
      {res_cols}
    FROM ({long_src}) l WHERE l.residence_id <> 'ALL' GROUP BY l.month, l.residence_id) r
  JOIN (SELECT l.month,
      {grp_cols}
    FROM ({long_src}) l WHERE l.residence_id = 'ALL' GROUP BY l.month) g ON g.month = r.month
  JOIN {fq}.dim_month m ON m.month = r.month
  JOIN {fq}.dim_residence d ON d.residence_id = r.residence_id
  CROSS JOIN (SELECT SUM(beds) AS total_beds FROM {fq}.dim_residence) tb"""


def resolved_wide_sql(fq: str) -> str:
    """Scenario driver resolution in one aggregation over the (small) override table:
    expand each override to the months/homes it covers, rank it, and pivot with max_by.
      prio = level*4 + (NULL month ? 2 : 0) + (residence ALL ? 1 : 0); lowest wins, latest
      updated_at breaks ties. level 0 = the scenario itself, 1 = its base_scenario_id,
      2 = BASE overrides; anything not overridden falls back to the Base plan."""
    grp_list = ", ".join(f"'{d}'" for d in GROUP_DRIVERS)
    all_d = RES_DRIVERS + GROUP_DRIVERS
    ov_cols = ",\n      ".join(
        f"max_by(o.value, CASE WHEN o.driver_id = '{d}' THEN named_struct('p', -o.prio, 'u', o.updated_at) END) AS o_{d}"
        for d in all_d)
    sel = ",\n  ".join(f"COALESCE(ov.o_{d}, b.{d}) AS {d}" for d in all_d)
    flags = ",\n  ".join(f"ov.o_{d} IS NOT NULL AS ovr_{d}" for d in all_d)
    return f"""
WITH chain AS (
  SELECT scenario_id, scenario_id AS src_id, 0 AS lvl FROM {fq}.scenario
  UNION ALL
  SELECT scenario_id, base_scenario_id, 1 FROM {fq}.scenario
  WHERE base_scenario_id IS NOT NULL AND base_scenario_id NOT IN (scenario_id, 'BASE')
  UNION ALL
  SELECT scenario_id, 'BASE', 2 FROM {fq}.scenario WHERE scenario_id <> 'BASE'),
o AS (
  SELECT c.scenario_id, m.month, d.residence_id, i.driver_id, i.value, i.updated_at,
    c.lvl * 4 + CASE WHEN i.month IS NULL THEN 2 ELSE 0 END + CASE WHEN i.residence_id = 'ALL' THEN 1 ELSE 0 END AS prio
  FROM {fq}.scenario_driver_input i
  JOIN chain c ON c.src_id = i.scenario_id
  JOIN {fq}.dim_month m ON NOT m.is_actual AND (i.month IS NULL OR i.month = m.month)
  JOIN {fq}.dim_residence d ON (i.residence_id = 'ALL' OR i.residence_id = d.residence_id)
  WHERE i.value IS NOT NULL
    AND (i.residence_id = 'ALL' OR i.driver_id NOT IN ({grp_list}))),
ov AS (
  SELECT o.scenario_id, o.month, o.residence_id,
      {ov_cols}
  FROM o GROUP BY o.scenario_id, o.month, o.residence_id)
SELECT s.scenario_id, b.month, b.residence_id, b.days, b.fy_year, b.beds, b.bed_share,
  {sel},
  {flags}
FROM {fq}.scenario s
CROSS JOIN {fq}.driver_plan_base_wide b
LEFT JOIN ov ON ov.scenario_id = s.scenario_id AND ov.month = b.month AND ov.residence_id = b.residence_id"""


def calc_sql(fq: str, src: str, state: str, pl_mode: str) -> str:
    """Three-way engine. src = one row per scenario x month x home with drivers (+ gl_<acct>
    columns when pl_mode='gl', + adj_<acct> manual line inputs when pl_mode='model').
    state = per-home balances at the end of the month before src starts (balanced).
    Balance sheet ties by construction:
      cash_t = cash_0 + sum(NPBT + dep) - (rec_t - rec_0) + (pay_t - pay_0) + (RAD_t - RAD_0)
               - sum(capex) - sum(repayments)
      PP&E_t = PP&E_0 + sum(capex) - sum(dep);  loan_t = loan_0 - sum(repayments)
      equity_t = equity_0 + sum(NPBT)   (no tax or distributions modelled)
    RAD: departures = residents_prev x turnover; admissions = departures + growth in residents;
      inflow = admissions x RAD share x avg RAD (current price); refunds = turnover x RAD balance.
      Recursion B_t = (1 - k_t) B_t-1 + I_t solved in closed form with a running product."""
    if pl_mode == "gl":
        pl = ",\n    ".join(f"x.gl_{a.lower()} AS {a.lower() if a != 'INT' else 'intr'}" for a in PL_ACCOUNTS)
    else:
        pl = ",\n    ".join(f"{pl_expr(a)} + COALESCE(x.adj_{a.lower()}, 0) AS {a.lower() if a != 'INT' else 'intr'}"
                            for a in PL_ACCOUNTS)
    rev = " + ".join(a.lower() for a in PL_ACCOUNTS if a.startswith("REV"))
    exp = " + ".join(a.lower() for a in PL_ACCOUNTS if a.startswith("EXP"))
    win = "PARTITION BY scenario_id, residence_id ORDER BY month"
    return f"""
WITH x0 AS (
  SELECT s.*, st.cum_capex_prev, st.cash_prev, st.rec_prev, st.pay_prev, st.residents_prev, st.rad_prev,
    st.ppe_prev, st.loan_prev, st.equity_prev,
    s.beds * s.occupancy_pct / 100.0 * s.days AS obd,
    s.beds * s.occupancy_pct / 100.0 * s.days * s.care_minutes_prd / 60.0 AS care_hours,
    s.wage_rate_ph * (1 + s.oncost_pct / 100.0) AS emp_cost_ph,
    s.loan_repay_pm * s.bed_share AS repay,
    least(s.resident_turnover_pct_pm, 99.0) / 100.0 AS k
  FROM ({src}) s JOIN {state} st ON st.residence_id = s.residence_id),
x AS (
  SELECT x0.*,
    cum_capex_prev + SUM(capex_pm) OVER ({win}) AS cum_capex,
    SUM(capex_pm) OVER ({win}) AS cum_capex_h,
    SUM(repay) OVER ({win}) AS cum_repay_h,
    loan_prev - SUM(repay) OVER ({win}) + repay AS loan_open
  FROM x0),
p AS (
  SELECT x.*,
    {pl}
  FROM x),
q AS (
  SELECT p.*,
    {rev} AS revenue,
    {rev} - ({exp}) AS ebitda,
    {rev} - ({exp}) - dep - intr AS npbt,
    ({rev}) / days * debtor_days AS rec,
    (exp_agency + exp_catering + exp_property + exp_admin) / days * creditor_days AS pay,
    beds * occupancy_pct / 100.0 AS residents
  FROM p),
r AS (
  SELECT q.*,
    LAG(residents, 1, residents_prev) OVER ({win}) AS residents_lag,
    LAG(rec, 1, rec_prev) OVER ({win}) AS rec_lag,
    LAG(pay, 1, pay_prev) OVER ({win}) AS pay_lag,
    SUM(LN(1 - k)) OVER ({win}) AS log_surv,
    SUM(npbt) OVER ({win}) AS cum_npbt,
    SUM(dep) OVER ({win}) AS cum_dep
  FROM q),
t AS (
  SELECT r.*,
    greatest(0.0, residents_lag * k + residents - residents_lag) * rad_share_pct / 100.0 * avg_rad AS rad_in
  FROM r),
u AS (
  SELECT t.*,
    exp(log_surv) * (rad_prev + SUM(rad_in / exp(log_surv)) OVER ({win})) AS rad
  FROM t),
v AS (
  SELECT u.*,
    LAG(rad, 1, rad_prev) OVER ({win}) AS rad_lag,
    cash_prev + cum_npbt + cum_dep - (rec - rec_prev) + (pay - pay_prev) + (rad - rad_prev) - cum_capex_h - cum_repay_h AS cash
  FROM u)
SELECT scenario_id, month, residence_id, beds, days, occupancy_pct, obd, CAST(beds * days AS DOUBLE) AS abd,
  residents, care_hours,
  {', '.join(a.lower() if a != 'INT' else 'intr' for a in PL_ACCOUNTS)},
  revenue, ebitda, npbt,
  cash, rec, ppe_prev + cum_capex_h - cum_dep AS ppe, rad, pay, loan_open - repay AS loan,
  equity_prev + cum_npbt AS equity,
  cash - (npbt + dep - (rec - rec_lag) + (pay - pay_lag) + (rad - rad_lag) - capex_pm - repay) AS cash_opening,
  npbt + dep - (rec - rec_lag) + (pay - pay_lag) AS cf_operating,
  rad - rad_lag AS cf_rad_net,
  rad_in,
  (rad - rad_lag) - rad_in AS rad_out,
  -capex_pm AS cf_capex,
  -repay AS cf_loan_repay,
  npbt + dep - (rec - rec_lag) + (pay - pay_lag) + (rad - rad_lag) - capex_pm - repay AS cf_net,
  cum_capex
FROM v"""


def with_subtotals(rel: str, keys: list) -> str:
    """Posting lines + computed EBITDA and NPBT rows for the same keys."""
    k = ", ".join(keys)
    return f"""
  SELECT {k}, account_id, amount FROM ({rel}) b0
  UNION ALL
  SELECT {k}, stack(2, 'EBITDA', ebitda, 'NPBT', ebitda - dep - intr) AS (account_id, amount)
  FROM (
    SELECT {k},
      SUM(CASE WHEN account_id LIKE 'REV%' THEN amount WHEN account_id LIKE 'EXP%' THEN -amount ELSE 0 END) AS ebitda,
      SUM(CASE WHEN account_id = 'DEP' THEN amount ELSE 0 END) AS dep,
      SUM(CASE WHEN account_id = 'INT' THEN amount ELSE 0 END) AS intr
    FROM ({rel}) b1
    GROUP BY {k}) b2"""


# ----------------------------------------------------------------------------------------------
# Step: model
# ----------------------------------------------------------------------------------------------
def gen_driver_paths_sql(fq: str) -> str:
    """Generate every driver for every month (Jul 2023 - Jun 2028) per home, three versions:
      v_actual  truth + deterministic noise (used for months <= Oct 2026)
      v_plan    truth, no noise (Base plan for the horizon Nov 2026 - Jun 2028)
      v_budget  the FY27 budget as approved in mid-2026 (slightly optimistic)
    Stories baked in:
      * winter flu dip in occupancy every Jun-Aug, deeper in 2024
      * wage rise every July (FY24 40.20 -> FY28 47.20 A$/h); budget assumed 45.00 for FY27
      * care minutes 200 -> 215 from Oct 2024 (sector mandate)
      * Northbrook (newest home) fills from 90% towards ~95%
      * Coral Pines: staff departures from Jan 2026 -> agency share climbs to ~15% of care hours
        at a 52% premium, occupancy drops ~3 pts; Base plan glides agency back to ~6% by Jun 2027
        and a A$1.5M refurbishment lands May 2027. Budget assumed 4.5% agency, no occupancy drop."""
    n = noise
    # (driver_id, truth_expr, actual_expr(truth alias 'T'), budget_expr)
    specs = [
        ("occupancy_pct",
         "least(99.0, occ_base + season_occ + flu24 + nbr_ramp + crp_occ + 0.2 * fy_idx)",
         f"least(99.5, @T + 0.45 * {n('occ')})",
         "least(99.0, occ_base + season_occ + nbr_ramp + 0.2 * fy_idx + 1.0)"),
        ("anacc_rate_pd",
         "element_at(array(262.0, 280.0, 291.0, 298.5, 307.0), fy_idx + 1) * casemix",
         f"@T * (1 + 0.004 * {n('anacc')})", "T"),
        ("bdf_rate_pd", "element_at(array(61.0, 62.5, 63.25, 64.6, 66.0), fy_idx + 1)", "@T", "T"),
        ("dap_share_pct", "dap_share", f"@T + 0.8 * {n('dapsh')}", "T"),
        ("dap_rate_pd", "dap_rate0 * pow(1.03, fy_idx)", f"@T * (1 + 0.01 * {n('daprt')})", "T"),
        ("addl_services_pd", "addl0 * pow(1.03, fy_idx)", f"@T * (1 + 0.02 * {n('addl')})", "T"),
        ("care_minutes_prd", "CASE WHEN month < DATE'2024-10-01' THEN 200.0 ELSE 215.0 END",
         f"@T + 2.5 * {n('cmin')}", "T"),
        ("wage_rate_ph", "element_at(array(40.2, 42.6, 44.1, 45.6, 47.2), fy_idx + 1)",
         f"@T * (1 + 0.006 * {n('wage')})", "45.0"),
        ("oncost_pct", "element_at(array(23.0, 23.5, 24.0, 24.0, 24.0), fy_idx + 1)", "@T", "T"),
        ("agency_share_pct",
         "agency_base + CASE fy_idx WHEN 0 THEN 3.0 WHEN 1 THEN 1.0 ELSE 0.0 END + winter * 1.0 + crp_agency",
         f"greatest(0.0, @T + 0.6 * {n('agsh')})",
         "agency_base - 0.5 + winter * 0.5"),
        ("agency_premium_pct",
         "CASE WHEN residence_id = 'CRP' AND t BETWEEN 30 AND 39 THEN 52.0 "
         "WHEN residence_id = 'CRP' AND t BETWEEN 40 AND 47 THEN 50.0 ELSE 45.0 END",
         f"@T + 1.5 * {n('agpr')}", "45.0"),
        ("catering_pd", "70.0 * pow(1.035, fy_idx) + catering_adj", f"@T * (1 + 0.015 * {n('cat')})", "T"),
        ("property_fixed_pm", "beds * prop_per_bed0 * pow(1.03, fy_idx) * (1 + 0.04 * winter)",
         f"@T * (1 + 0.03 * {n('prop')})", "T"),
        ("rad_share_pct", "rad_share", f"@T + 0.6 * {n('radsh')}", "T"),
        ("avg_rad", "avg_rad0 * pow(1.04, t / 12.0)", f"@T * (1 + 0.015 * {n('rad')})", "T"),
        ("resident_turnover_pct_pm", "turnover_base + 0.6 * winter", f"@T + 0.35 * {n('turn')}", "T"),
        ("debtor_days", "CAST(debtor_days AS DOUBLE)", f"@T + 1.0 * {n('dd')}", "T"),
        ("creditor_days", "CAST(creditor_days AS DOUBLE)", f"@T + 1.5 * {n('cd')}", "T"),
        ("capex_pm",
         "beds * capex_per_bed * pow(1.03, fy_idx) + CASE "
         "WHEN residence_id = 'LGV' AND month = DATE'2025-03-01' THEN 1200000 "
         "WHEN residence_id = 'KLG' AND month = DATE'2026-02-01' THEN 850000 "
         "WHEN residence_id = 'CRP' AND month = DATE'2027-05-01' THEN 1500000 ELSE 0 END",
         f"@T * (1 + 0.10 * {n('capex')})", "T"),
    ]
    truth_cols = ",\n    ".join(f"{e} AS t_{d}" for d, e, _, _ in specs)
    act_cols = ",\n    ".join(f"{a.replace('@T', f't_{d}')} AS a_{d}" for d, _, a, _ in specs)
    bud_cols = ",\n    ".join(f"{('t_' + d) if b == 'T' else b} AS b_{d}"
                              for d, _, _, b in specs)
    stack = ",\n      ".join(f"'{d}', CAST(a_{d} AS DOUBLE), CAST(t_{d} AS DOUBLE), CAST(b_{d} AS DOUBLE)"
                             for d, _, _, _ in specs)

    gspecs = [
        ("admin_fixed_pm", "element_at(array(600000.0, 625000.0, 650000.0, 675000.0, 695000.0), fy_idx + 1)",
         "@T * (1 + 0.02 * " + noise("admin", key="'ALL|', CAST(month AS STRING)") + ")", "T"),
        ("loan_repay_pm", "400000.0", "@T", "T"),
        ("interest_rate_pct", "element_at(array(6.6, 6.9, 6.4, 6.1, 6.0), fy_idx + 1)", "@T", "T"),
    ]
    g_truth = ",\n    ".join(f"{e} AS t_{d}" for d, e, _, _ in gspecs)
    g_act = ",\n    ".join(f"{a.replace('@T', f't_{d}')} AS a_{d}" for d, _, a, _ in gspecs)
    g_stack = ",\n      ".join(f"'{d}', CAST(a_{d} AS DOUBLE), CAST(t_{d} AS DOUBLE), CAST(t_{d} AS DOUBLE)"
                               for d, _, _, _ in gspecs)

    # '@T' in the actual templates is the placeholder for the truth column of the same driver.
    return f"""
CREATE OR REPLACE TABLE {fq}.gen_driver_paths
COMMENT 'Internal: generated driver paths (actual = truth + noise, plan = truth, budget = FY27 budget assumptions).'
AS
WITH b AS (
  SELECT m.month, m.t, m.fy_year, m.is_actual, month(m.month) AS moy, m.fy_year - 2024 AS fy_idx,
    element_at(array(0.4, 0.5, 0.5, 0.3, 0.0, -0.6, -1.6, -2.0, -1.1, -0.2, 0.3, 0.4), month(m.month)) AS season_occ,
    CASE WHEN month(m.month) IN (6, 7, 8) THEN 1 ELSE 0 END AS winter,
    p.*
  FROM {fq}.dim_month m CROSS JOIN {fq}.gen_residence_params p),
s AS (
  SELECT b.*,
    CASE WHEN month BETWEEN DATE'2024-06-01' AND DATE'2024-08-01' THEN -1.2 ELSE 0.0 END AS flu24,
    CASE WHEN residence_id = 'NBR' THEN least(t, 30) / 30.0 * 4.5 ELSE 0.0 END AS nbr_ramp,
    CASE WHEN residence_id <> 'CRP' OR t < 33 THEN 0.0
         WHEN t <= 39 THEN -least(3.0, (t - 32) * 1.0)
         WHEN t <= 47 THEN -3.0 + (t - 39) * (2.5 / 8)
         ELSE -0.5 END AS crp_occ,
    CASE WHEN residence_id <> 'CRP' OR t < 30 THEN 0.0
         WHEN t <= 39 THEN least(9.5, (t - 29) * 1.3)
         WHEN t <= 47 THEN 9.0 - (t - 40) * 1.0
         ELSE 1.0 END AS crp_agency
  FROM b),
tr AS (SELECT s.*,
    {truth_cols}
  FROM s),
ac AS (SELECT tr.*,
    {act_cols},
    {bud_cols}
  FROM tr),
res_long AS (
  SELECT month, residence_id, is_actual, fy_year,
    stack({len(specs)},
      {stack}
    ) AS (driver_id, v_actual, v_plan, v_budget)
  FROM ac),
gb AS (
  SELECT m.month, m.t, m.fy_year, m.is_actual, m.fy_year - 2024 AS fy_idx FROM {fq}.dim_month m),
gt AS (SELECT gb.*,
    {g_truth}
  FROM gb),
ga AS (SELECT gt.*,
    {g_act}
  FROM gt),
grp_long AS (
  SELECT month, 'ALL' AS residence_id, is_actual, fy_year,
    stack({len(gspecs)},
      {g_stack}
    ) AS (driver_id, v_actual, v_plan, v_budget)
  FROM ga)
SELECT month, residence_id, driver_id, is_actual, fy_year,
  round(v_actual, 4) AS v_actual, round(v_plan, 4) AS v_plan, round(v_budget, 4) AS v_budget
FROM (SELECT * FROM res_long UNION ALL SELECT * FROM grp_long)"""


def model_statements(fq: str):
    """Ordered (label, sql) list for the model step."""
    cat, sch = fq.split(".")
    st = []
    st.append(("schema", f"CREATE SCHEMA IF NOT EXISTS {fq} COMMENT "
                         "'Ridgeline finance planner - generated sample finance data. Built by the setup job.'"))

    # ---------------- dimensions ----------------
    st.append(("dim_month", f"""
CREATE OR REPLACE TABLE {fq}.dim_month
COMMENT 'Calendar: first-of-month dates Jul 2023 - Jun 2028, AU financial year (FY27 = Jul 2026 - Jun 2027).'
AS
SELECT month, t, fy_year, concat('FY', right(CAST(fy_year AS STRING), 2)) AS fy,
  fy_month_num, days, is_actual, date_format(month, 'MMM yyyy') AS month_label
FROM (
  SELECT month,
    CAST(months_between(month, DATE'{ACTUAL_START}') AS INT) AS t,
    year(month) + CASE WHEN month(month) >= 7 THEN 1 ELSE 0 END AS fy_year,
    ((month(month) + 5) % 12) + 1 AS fy_month_num,
    day(last_day(month)) AS days,
    month <= DATE'{ACTUAL_END}' AS is_actual
  FROM (SELECT explode(sequence(DATE'{ACTUAL_START}', DATE'{HORIZON_END}', INTERVAL 1 MONTH)) AS month))"""))

    st.append(("dim_residence", f"""
CREATE OR REPLACE TABLE {fq}.dim_residence
  (residence_id STRING, residence_name STRING, suburb STRING, beds INT, opened DATE, sort INT)
COMMENT 'Ridgeline Care operating homes.'"""))
    st.append(("dim_residence rows", f"""
INSERT INTO {fq}.dim_residence VALUES
  {values([r[:6] for r in RESIDENCES])}"""))

    st.append(("gen_residence_params", f"""
CREATE OR REPLACE TABLE {fq}.gen_residence_params
COMMENT 'Internal: per-home generation parameters for the sample data.'
AS SELECT * FROM VALUES
  {values([(r[0], r[3]) + r[6:] for r in RESIDENCES])}
AS t(residence_id, beds, occ_base, casemix, dap_rate0, addl0, avg_rad0, rad_share, dap_share,
     prop_per_bed0, catering_adj, debtor_days, creditor_days, capex_per_bed, turnover_base, agency_base)"""))

    st.append(("dim_account", f"""
CREATE OR REPLACE TABLE {fq}.dim_account
  (account_id STRING, account_name STRING, statement STRING, section STRING, line_order INT, sign INT)
COMMENT 'Chart of accounts for P&L (PL), balance sheet (BS) and cash flow (CF). PL amounts are positive magnitudes; contribution = sign * amount. Section Subtotal rows are computed - do not add them to posting lines.'"""))
    st.append(("dim_account rows", f"INSERT INTO {fq}.dim_account VALUES\n  {values(DIM_ACCOUNT)}"))

    st.append(("dim_driver", f"""
CREATE OR REPLACE TABLE {fq}.dim_driver
  (driver_id STRING, driver_name STRING, unit STRING, level STRING, min DOUBLE, max DOUBLE, step DOUBLE, sort INT)
COMMENT 'Planning drivers. level = residence (per home) or group (stored on residence_id ALL). Percentages are in percent points (93.5 = 93.5%).'"""))
    st.append(("dim_driver rows", f"""
INSERT INTO {fq}.dim_driver VALUES
  {values([(d[0], d[1], d[2], d[3], float(d[4]), float(d[5]), float(d[6]), i + 1) for i, d in enumerate(DIM_DRIVER)])}"""))

    # ---------------- generated drivers ----------------
    st.append(("gen_driver_paths", gen_driver_paths_sql(fq)))

    st.append(("fact_actual_drivers", f"""
CREATE OR REPLACE TABLE {fq}.fact_actual_drivers
COMMENT 'Actual operating drivers Jul 2023 - Oct 2026 (occupancy, rates, care minutes, agency share...). Group drivers on residence_id ALL.'
AS SELECT month, residence_id, driver_id, v_actual AS value
FROM {fq}.gen_driver_paths WHERE is_actual"""))

    st.append(("driver_plan_base", f"""
CREATE OR REPLACE TABLE {fq}.driver_plan_base
COMMENT 'Internal: Base plan drivers for the horizon Nov 2026 - Jun 2028 (fallback for every scenario).'
AS SELECT month, residence_id, driver_id, v_plan AS value
FROM {fq}.gen_driver_paths WHERE NOT is_actual"""))

    st.append(("fact_budget_drivers", f"""
CREATE OR REPLACE TABLE {fq}.fact_budget_drivers
COMMENT 'FY27 approved budget driver assumptions (Jul 2026 - Jun 2027).'
AS SELECT month, residence_id, driver_id, v_budget AS value
FROM {fq}.gen_driver_paths WHERE fy_year = {BUDGET_FY}"""))

    # ---------------- actual + budget GL from the same model ----------------
    actual_long = f"SELECT 'ACTUAL' AS scenario_id, month, residence_id, driver_id, value FROM {fq}.fact_actual_drivers"
    gl_noise_amp = {"REV_ANACC": 0.004, "REV_BDF": 0.003, "REV_DAP": 0.01, "REV_ADDL": 0.03, "REV_OTHER": 0.03,
                    "EXP_CARE_WAGES": 0.012, "EXP_AGENCY": 0.05, "EXP_CATERING": 0.025,
                    "EXP_PROPERTY": 0.04, "EXP_ADMIN": 0.02, "DEP": 0.0, "INT": 0.0}
    amp_case = "CASE p.account_id " + " ".join(f"WHEN '{a}' THEN {v}" for a, v in gl_noise_amp.items()) + " ELSE 0 END"
    gl_key = "p.residence_id, '|', CAST(p.month AS STRING), '|', p.account_id"
    st.append(("fact_actual_gl", f"""
CREATE OR REPLACE TABLE {fq}.fact_actual_gl
COMMENT 'Actual general ledger by home and month, Jul 2023 - Oct 2026 (AUD, positive magnitudes; see dim_account.sign).'
AS
SELECT p.month, p.residence_id, p.account_id,
  round(p.amount * (1 + {amp_case} * {noise('gl', key=gl_key)}), 2) AS amount
FROM ({pl_lines_sql(wide_sql(fq, actual_long))}) p"""))

    budget_long = f"""
    SELECT 'BUDGET' AS scenario_id, month, residence_id, driver_id, value FROM {fq}.fact_actual_drivers
    WHERE month < DATE'{BUDGET_FY - 1}-07-01'
    UNION ALL
    SELECT 'BUDGET', month, residence_id, driver_id, value FROM {fq}.fact_budget_drivers"""
    st.append(("fact_budget_gl", f"""
CREATE OR REPLACE TABLE {fq}.fact_budget_gl
COMMENT 'FY27 approved budget by home and month (Jul 2026 - Jun 2027), same shape as fact_actual_gl.'
AS
SELECT p.month, p.residence_id, p.account_id, round(p.amount, 2) AS amount
FROM ({pl_lines_sql(wide_sql(fq, budget_long))}) p
JOIN {fq}.dim_month m ON m.month = p.month AND m.fy_year = {BUDGET_FY}"""))

    # ---------------- write-back tables (reset to seed on every run) ----------------
    st.append(("scenario", f"""
CREATE OR REPLACE TABLE {fq}.scenario
  (scenario_id STRING, scenario_name STRING, base_scenario_id STRING, description STRING,
   created_by STRING, created_at TIMESTAMP, updated_by STRING, updated_at TIMESTAMP, locked BOOLEAN)
COMMENT 'Write-back: planning scenarios. Seeded Base, Upside, Downside.'"""))
    st.append(("scenario rows", f"""
INSERT INTO {fq}.scenario VALUES
  ('BASE', 'Base', NULL, 'Current trajectory: Coral Pines agency glide path to ~6% by Jun 2027, July wage rise 3.5%.', 'seed', current_timestamp(), 'seed', current_timestamp(), false),
  ('UPSIDE', 'Upside', 'BASE', 'Occupancy +2 pts every home, agency share 40% lower than Base.', 'seed', current_timestamp(), 'seed', current_timestamp(), false),
  ('DOWNSIDE', 'Downside', 'BASE', 'Occupancy -3 pts every home, care wages +4%, agency share 50% higher than Base.', 'seed', current_timestamp(), 'seed', current_timestamp(), false)"""))

    st.append(("scenario_driver_input", f"""
CREATE OR REPLACE TABLE {fq}.scenario_driver_input
  (scenario_id STRING, residence_id STRING, month DATE, driver_id STRING, value DOUBLE,
   updated_by STRING, updated_at TIMESTAMP)
COMMENT 'Write-back: driver overrides (absolute values). residence_id ALL = group driver (or all homes). month NULL = every horizon month. Resolution: exact month > NULL month > base scenario > Base plan. Seeded Upside/Downside rows are month-specific.'"""))
    st.append(("scenario_driver_input seed", f"""
INSERT INTO {fq}.scenario_driver_input
SELECT 'UPSIDE', residence_id, month, driver_id,
  round(CASE driver_id WHEN 'occupancy_pct' THEN least(99.0, value + 2.0)
                       WHEN 'agency_share_pct' THEN value * 0.6 END, 2),
  'seed', current_timestamp()
FROM {fq}.driver_plan_base WHERE driver_id IN ('occupancy_pct', 'agency_share_pct')
UNION ALL
SELECT 'DOWNSIDE', residence_id, month, driver_id,
  round(CASE driver_id WHEN 'occupancy_pct' THEN value - 3.0
                       WHEN 'wage_rate_ph' THEN value * 1.04
                       WHEN 'agency_share_pct' THEN value * 1.5 END, 2),
  'seed', current_timestamp()
FROM {fq}.driver_plan_base WHERE driver_id IN ('occupancy_pct', 'wage_rate_ph', 'agency_share_pct')"""))

    st.append(("budget_line_input", f"""
CREATE OR REPLACE TABLE {fq}.budget_line_input
  (scenario_id STRING, residence_id STRING, month DATE, account_id STRING, amount DOUBLE, note STRING,
   updated_by STRING, updated_at TIMESTAMP)
COMMENT 'Write-back: manual P&L line adjustments (AUD, same sign convention as GL) added on top of the driver model for horizon months. residence_id ALL is allocated by bed share. Non-PL accounts are ignored.'"""))

    st.append(("input_audit", f"""
CREATE OR REPLACE TABLE {fq}.input_audit
  (event_id STRING, scenario_id STRING, table_name STRING, key_json STRING, old_value STRING, new_value STRING,
   changed_by STRING, changed_at TIMESTAMP)
COMMENT 'Write-back: append-only audit of every input change made through the app.'"""))

    # ---------------- views: deterministic model ----------------
    # ---------------- live scenario engine ----------------
    # Design for speed (see docs/DECISIONS.md): everything that cannot change after the build
    # (actual months, Base plan drivers) is materialized; the views only compute the 20 horizon
    # months, from the closing state at Oct 2026, with one shuffle for the windows.
    st.append(("driver_plan_base_wide", f"""
CREATE OR REPLACE TABLE {fq}.driver_plan_base_wide
COMMENT 'Internal: Base plan drivers for the horizon, one row per month x home (group drivers repeated), plus calendar and bed share.'
AS {pivot_sql(fq, f"SELECT month, residence_id, driver_id, value FROM {fq}.driver_plan_base")}"""))

    gl_cols = ",\n      ".join(f"SUM(CASE WHEN account_id = '{a}' THEN amount END) AS gl_{a.lower()}" for a in PL_ACCOUNTS)
    act_src = f"""
    SELECT 'ACTUAL' AS scenario_id, w.*, g.* EXCEPT (month, residence_id)
    FROM ({pivot_sql(fq, f"SELECT month, residence_id, driver_id, value FROM {fq}.fact_actual_drivers")}) w
    JOIN (SELECT month, residence_id,
      {gl_cols}
      FROM {fq}.fact_actual_gl GROUP BY month, residence_id) g
      ON g.month = w.month AND g.residence_id = w.residence_id"""
    st.append(("calc_state_open", f"""
CREATE OR REPLACE TABLE {fq}.calc_state_open
COMMENT 'Internal: opening balance sheet at 30 Jun 2023 per home (balanced by construction: equity = net assets).'
AS
SELECT residence_id, 0.0 AS cum_capex_prev, cash_prev, rec_prev, pay_prev, residents_prev, rad_prev, ppe_prev, loan_prev,
  cash_prev + rec_prev + ppe_prev - pay_prev - rad_prev - loan_prev AS equity_prev
FROM (
  SELECT a.residence_id,
    CAST(a.beds * {CASH_PER_BED} AS DOUBLE) AS cash_prev,
    ({' + '.join(f'a.gl_{x.lower()}' for x in PL_ACCOUNTS if x.startswith('REV'))}) / a.days * a.debtor_days AS rec_prev,
    (a.gl_exp_agency + a.gl_exp_catering + a.gl_exp_property + a.gl_exp_admin) / a.days * a.creditor_days AS pay_prev,
    a.beds * a.occupancy_pct / 100.0 AS residents_prev,
    a.beds * a.occupancy_pct / 100.0 * a.rad_share_pct / 100.0 * a.avg_rad * {RAD_BOOK_FACTOR} AS rad_prev,
    CAST(a.beds * {PPE_PER_BED} AS DOUBLE) AS ppe_prev,
    CAST({LOAN0} AS DOUBLE) * a.bed_share AS loan_prev
  FROM ({act_src}) a
  WHERE a.month = DATE'{ACTUAL_START}')"""))

    st.append(("calc_actual", f"""
CREATE OR REPLACE TABLE {fq}.calc_actual
COMMENT 'Internal: three-way engine output for actual months (Jul 2023 - Oct 2026), identical for every scenario.'
AS SELECT * EXCEPT (scenario_id) FROM ({calc_sql(fq, act_src, f'{fq}.calc_state_open', 'gl')})"""))

    st.append(("calc_state_horizon", f"""
CREATE OR REPLACE TABLE {fq}.calc_state_horizon
COMMENT 'Internal: closing balances at Oct 2026 per home = opening state for the plan horizon.'
AS
SELECT residence_id, cum_capex AS cum_capex_prev, cash AS cash_prev, rec AS rec_prev, pay AS pay_prev,
  residents AS residents_prev, rad AS rad_prev, ppe AS ppe_prev, loan AS loan_prev, equity AS equity_prev
FROM {fq}.calc_actual WHERE month = DATE'{ACTUAL_END}'"""))

    st.append(("v_drivers_wide", f"""
CREATE OR REPLACE VIEW {fq}.v_drivers_wide
COMMENT 'Internal: resolved horizon drivers, one row per scenario x month x home (group drivers repeated). ovr_<driver> = overridden by a scenario input.'
AS {resolved_wide_sql(fq)}"""))

    res_stack = ",\n  ".join(f"'{d}', {d}, ovr_{d}" for d in RES_DRIVERS)
    grp_stack = ",\n  ".join(f"'{d}', {d}, ovr_{d}" for d in GROUP_DRIVERS)
    st.append(("v_driver_resolved", f"""
CREATE OR REPLACE VIEW {fq}.v_driver_resolved
  (scenario_id, month, residence_id, driver_id, value, is_override)
COMMENT 'Resolved planning drivers per scenario for the horizon (Nov 2026 - Jun 2028). Priority: scenario exact month > scenario NULL month > base scenario > Base overrides > Base plan; a home-specific row beats residence_id ALL. Group drivers on residence_id ALL. Percentages in percent points.'
AS
SELECT scenario_id, month, residence_id, driver_id, value, is_override
FROM {fq}.v_drivers_wide
LATERAL VIEW stack({len(RES_DRIVERS)},
  {res_stack}) s AS driver_id, value, is_override
UNION ALL
SELECT scenario_id, month, 'ALL', driver_id, value, is_override
FROM {fq}.v_drivers_wide
LATERAL VIEW stack({len(GROUP_DRIVERS)},
  {grp_stack}) s AS driver_id, value, is_override
WHERE residence_id = '{RESIDENCES[0][0]}'"""))

    adj_cols = ",\n      ".join(
        f"SUM(CASE WHEN i.account_id = '{a}' THEN i.amount * CASE WHEN i.residence_id = 'ALL' "
        f"THEN CAST(d.beds AS DOUBLE) / tb.total_beds ELSE 1.0 END END) AS adj_{a.lower()}" for a in PL_ACCOUNTS)
    hz_src = f"""
    SELECT w.*, a.* EXCEPT (scenario_id, month, residence_id)
    FROM {fq}.v_drivers_wide w
    LEFT JOIN (
      SELECT i.scenario_id, i.month, d.residence_id,
      {adj_cols}
      FROM {fq}.budget_line_input i
      JOIN {fq}.dim_residence d ON (i.residence_id = d.residence_id OR i.residence_id = 'ALL')
      CROSS JOIN (SELECT SUM(beds) AS total_beds FROM {fq}.dim_residence) tb
      WHERE i.amount IS NOT NULL AND i.month >= DATE'{HORIZON_START}'
      GROUP BY i.scenario_id, i.month, d.residence_id) a
      ON a.scenario_id = w.scenario_id AND a.month = w.month AND a.residence_id = w.residence_id"""
    st.append(("v_calc_horizon", f"""
CREATE OR REPLACE VIEW {fq}.v_calc_horizon
COMMENT 'Internal: three-way engine for the horizon (driver model P&L + manual line inputs -> balance sheet and cash flow), live from scenario inputs.'
AS {calc_sql(fq, hz_src, f'{fq}.calc_state_horizon', 'model')}"""))

    st.append(("v_calc_scenario", f"""
CREATE OR REPLACE VIEW {fq}.v_calc_scenario
COMMENT 'Three-way engine, one row per scenario x month x home, Jul 2023 - Jun 2028 (actual months repeat in every scenario). Source of v_pl_scenario, v_bs_scenario, v_cf_scenario, v_kpi_scenario and v_bs_check.'
AS
SELECT s.scenario_id, a.* FROM {fq}.calc_actual a CROSS JOIN {fq}.scenario s
UNION ALL
SELECT * FROM {fq}.v_calc_horizon"""))

    pl_stack = ",\n  ".join(f"'{a}', {c}" for a, c in
                            [(a, a.lower() if a not in ('INT',) else 'intr') for a in PL_ACCOUNTS] +
                            [("EBITDA", "ebitda"), ("NPBT", "npbt")])
    st.append(("v_pl_scenario", f"""
CREATE OR REPLACE VIEW {fq}.v_pl_scenario
  (scenario_id, month, residence_id, account_id, amount)
COMMENT 'P&L by scenario, month and home (AUD, positive magnitudes; contribution = dim_account.sign * amount). Actual months (<= Oct 2026) = actual GL, identical in every scenario; horizon = driver model + manual line inputs. Includes computed EBITDA and NPBT rows (section Subtotal). Always filter one scenario_id unless comparing scenarios.'
AS
SELECT scenario_id, month, residence_id, account_id, amount
FROM {fq}.v_calc_scenario
LATERAL VIEW stack({len(PL_ACCOUNTS) + 2},
  {pl_stack}) s AS account_id, amount"""))

    st.append(("v_bs_scenario", f"""
CREATE OR REPLACE VIEW {fq}.v_bs_scenario
  (scenario_id, month, residence_id, account_id, amount)
COMMENT 'Month-end balance sheet by scenario and home (AUD, positive balances). Balances: never sum across months - take the period-end month. Total assets = total liabilities + equity every month, every scenario.'
AS
SELECT scenario_id, month, residence_id, account_id, amount
FROM {fq}.v_calc_scenario
LATERAL VIEW stack(10,
  'BS_CASH', cash, 'BS_REC', rec, 'BS_PPE', ppe, 'BS_TOTAL_ASSETS', cash + rec + ppe,
  'BS_RAD', rad, 'BS_PAY', pay, 'BS_LOAN', loan, 'BS_TOTAL_LIAB', rad + pay + loan,
  'BS_EQUITY', equity, 'BS_TOTAL_LIAB_EQUITY', rad + pay + loan + equity) s AS account_id, amount"""))

    st.append(("v_cf_scenario", f"""
CREATE OR REPLACE VIEW {fq}.v_cf_scenario
  (scenario_id, month, residence_id, account_id, amount)
COMMENT 'Monthly cash flow by scenario and home (AUD, + inflow / - outflow). Flows sum across months; opening/closing cash are balances. CF_RAD_IN / CF_RAD_OUT (section Memo) are the detail of CF_RAD_NET.'
AS
SELECT scenario_id, month, residence_id, account_id, amount
FROM {fq}.v_calc_scenario
LATERAL VIEW stack(9,
  'CF_OPENING_CASH', cash_opening, 'CF_OPERATING', cf_operating, 'CF_RAD_NET', cf_rad_net,
  'CF_RAD_IN', rad_in, 'CF_RAD_OUT', rad_out, 'CF_CAPEX', cf_capex, 'CF_LOAN_REPAY', cf_loan_repay,
  'CF_NET_CHANGE', cf_net, 'CF_CLOSING_CASH', cash) s AS account_id, amount"""))

    st.append(("v_bs_check", f"""
CREATE OR REPLACE VIEW {fq}.v_bs_check
COMMENT 'Balance check per scenario x month, per home and group (residence_id ALL): out_of_balance = assets - liabilities - equity. Expect balanced = true everywhere.'
AS
WITH r AS (
  SELECT scenario_id, month, residence_id, cash + rec + ppe AS total_assets, rad + pay + loan AS total_liabilities, equity
  FROM {fq}.v_calc_scenario),
u AS (
  SELECT * FROM r
  UNION ALL
  SELECT scenario_id, month, 'ALL', SUM(total_assets), SUM(total_liabilities), SUM(equity)
  FROM r GROUP BY scenario_id, month)
SELECT scenario_id, month, residence_id, total_assets, total_liabilities, equity,
  total_assets - total_liabilities - equity AS out_of_balance,
  abs(total_assets - total_liabilities - equity) <= 1 AS balanced
FROM u"""))

    gl_sub = lambda t: with_subtotals(f"SELECT month, residence_id, account_id, amount FROM {fq}.{t}",
                                      ["month", "residence_id"])
    st.append(("v_pl_vs_budget", f"""
CREATE OR REPLACE VIEW {fq}.v_pl_vs_budget
  (month, residence_id, account_id, actual, budget, prior_year)
COMMENT 'Actual vs FY27 budget vs prior-year actual by month, home and P&L account (incl. EBITDA, NPBT). Months Jul 2023 - Jun 2027; actual is NULL after Oct 2026, budget exists for FY27 only. Variance = actual - budget.'
AS
WITH act AS ({gl_sub('fact_actual_gl')}),
bud AS ({gl_sub('fact_budget_gl')}),
grid AS (
  SELECT m.month, d.residence_id, a.account_id
  FROM {fq}.dim_month m CROSS JOIN {fq}.dim_residence d CROSS JOIN {fq}.dim_account a
  WHERE a.statement = 'PL' AND m.fy_year <= {BUDGET_FY})
SELECT g.month, g.residence_id, g.account_id, act.amount AS actual, bud.amount AS budget, py.amount AS prior_year
FROM grid g
LEFT JOIN act ON act.month = g.month AND act.residence_id = g.residence_id AND act.account_id = g.account_id
LEFT JOIN bud ON bud.month = g.month AND bud.residence_id = g.residence_id AND bud.account_id = g.account_id
LEFT JOIN act py ON py.month = add_months(g.month, -12) AND py.residence_id = g.residence_id AND py.account_id = g.account_id"""))

    st.append(("v_kpi_scenario", f"""
CREATE OR REPLACE VIEW {fq}.v_kpi_scenario
COMMENT 'KPI base for metric view mv_pl: one row per scenario x month x home with revenue, labour, EBITDA, bed days, budget and prior-year values. Actual months repeat in every scenario - always filter one scenario.'
AS
WITH bud AS (
  SELECT month, residence_id,
    SUM(CASE WHEN account_id LIKE 'REV%' THEN amount END) AS budget_revenue,
    SUM(CASE WHEN account_id LIKE 'REV%' THEN amount WHEN account_id LIKE 'EXP%' THEN -amount END) AS budget_ebitda
  FROM {fq}.fact_budget_gl GROUP BY month, residence_id)
SELECT c.scenario_id, s.scenario_name, c.month, m.fy, m.fy_month_num, m.is_actual,
  CASE WHEN m.is_actual THEN 'Actual' ELSE 'Plan' END AS period_type,
  c.residence_id, d.residence_name,
  c.revenue, c.exp_care_wages AS care_wages, c.exp_agency AS agency_premium,
  c.exp_care_wages + c.exp_agency AS labour_cost,
  c.ebitda, c.npbt, c.obd AS occupied_bed_days, c.abd AS available_bed_days,
  bud.budget_revenue, bud.budget_ebitda,
  LAG(c.revenue, 12) OVER (PARTITION BY c.scenario_id, c.residence_id ORDER BY c.month) AS revenue_py,
  LAG(c.ebitda, 12) OVER (PARTITION BY c.scenario_id, c.residence_id ORDER BY c.month) AS ebitda_py
FROM {fq}.v_calc_scenario c
JOIN {fq}.scenario s ON s.scenario_id = c.scenario_id
JOIN {fq}.dim_month m ON m.month = c.month
JOIN {fq}.dim_residence d ON d.residence_id = c.residence_id
LEFT JOIN bud ON bud.month = c.month AND bud.residence_id = c.residence_id"""))

    # Metric view: version 1.1, simple aggregate measures (no experimental window measures).
    st.append(("mv_pl", f"""
CREATE OR REPLACE VIEW {fq}.mv_pl
WITH METRICS
LANGUAGE YAML
COMMENT 'Ridgeline finance KPIs by scenario, month, financial year and home. Always filter one scenario (default Base) unless comparing scenarios.'
AS $$
version: 1.1
source: {fq}.v_kpi_scenario
comment: "Ridgeline Care P&L KPIs. Actual months (to Oct 2026) repeat in every scenario, so always filter scenario."
dimensions:
  - name: scenario
    expr: scenario_name
    comment: "Planning scenario: Base, Upside, Downside (or user-created)."
  - name: month
    expr: month
    comment: "First day of the month."
  - name: financial_year
    expr: fy
    comment: "Australian financial year, e.g. FY27 = Jul 2026 - Jun 2027."
  - name: residence
    expr: residence_name
    comment: "Aged-care home: Laurel Grove, Coral Pines, Kestrel Gardens, Saltbush Bay, Northbrook."
  - name: period_type
    expr: period_type
    comment: "Actual (Jul 2023 - Oct 2026) or Plan (Nov 2026 - Jun 2028)."
measures:
  - name: revenue
    expr: SUM(revenue)
    comment: "Total revenue AUD (AN-ACC care funding, basic daily fee, DAP, additional services, other)."
  - name: ebitda
    expr: SUM(ebitda)
    comment: "EBITDA AUD."
  - name: npbt
    expr: SUM(npbt)
    comment: "Net profit before tax AUD."
  - name: ebitda_margin
    expr: SUM(ebitda) / NULLIF(SUM(revenue), 0)
    comment: "EBITDA / revenue (ratio, 0.15 = 15%)."
  - name: labour_cost
    expr: SUM(labour_cost)
    comment: "Care wages + agency premium AUD."
  - name: agency_premium
    expr: SUM(agency_premium)
    comment: "Agency premium AUD (cost above employed staff for agency hours)."
  - name: labour_cost_pct_revenue
    expr: SUM(labour_cost) / NULLIF(SUM(revenue), 0)
    comment: "Labour cost as a share of revenue (ratio)."
  - name: occupancy
    expr: SUM(occupied_bed_days) / NULLIF(SUM(available_bed_days), 0)
    comment: "Occupied bed days / available bed days (ratio, 0.93 = 93%)."
  - name: occupied_bed_days
    expr: SUM(occupied_bed_days)
  - name: revenue_prior_year
    expr: SUM(revenue_py)
    comment: "Revenue in the same months one year earlier."
  - name: revenue_yoy_pct
    expr: (SUM(revenue) - SUM(revenue_py)) / NULLIF(SUM(revenue_py), 0)
    comment: "Revenue growth vs same months prior year (ratio)."
  - name: ebitda_yoy_pct
    expr: (SUM(ebitda) - SUM(ebitda_py)) / NULLIF(ABS(SUM(ebitda_py)), 0)
    comment: "EBITDA growth vs same months prior year (ratio)."
  - name: budget_revenue
    expr: SUM(budget_revenue)
    comment: "FY27 budget revenue AUD (FY27 months only)."
  - name: budget_ebitda
    expr: SUM(budget_ebitda)
    comment: "FY27 budget EBITDA AUD (FY27 months only)."
  - name: ebitda_vs_budget
    expr: SUM(CASE WHEN budget_ebitda IS NOT NULL THEN ebitda END) - SUM(budget_ebitda)
    comment: "EBITDA minus budget EBITDA over months that have a budget."
$$"""))
    return st


def step_model(r: Runner, fq: str):
    for label, sql in model_statements(fq):
        r.sql(sql, label)


# ----------------------------------------------------------------------------------------------
# Step: forecast
# ----------------------------------------------------------------------------------------------
def step_forecast(r: Runner, fq: str):
    obs = f"""
      SELECT month, residence_id,
        SUM(CASE WHEN account_id LIKE 'REV%' THEN amount ELSE 0 END) AS revenue,
        SUM(CASE WHEN account_id LIKE 'REV%' THEN amount WHEN account_id LIKE 'EXP%' THEN -amount ELSE 0 END) AS ebitda
      FROM {fq}.fact_actual_gl GROUP BY month, residence_id
      UNION ALL
      SELECT month, 'ALL',
        SUM(CASE WHEN account_id LIKE 'REV%' THEN amount ELSE 0 END),
        SUM(CASE WHEN account_id LIKE 'REV%' THEN amount WHEN account_id LIKE 'EXP%' THEN -amount ELSE 0 END)
      FROM {fq}.fact_actual_gl GROUP BY month"""
    # This workspace's ai_forecast rejects comma-separated value_col ("revenue,ebitda"), so the
    # two measures are forecast as separate series in one call: group key = home|measure.
    ai_sql = f"""
CREATE OR REPLACE TABLE {fq}.fact_forecast_ai
COMMENT 'Statistical baseline from ai_forecast on actual revenue and EBITDA (Jul 2023 - Oct 2026), per home and group (residence_id ALL), Nov 2026 - Jun 2028, 80% interval. method = ai_forecast.'
AS
SELECT CAST(f.month AS DATE) AS month, split_part(f.series, '|', 1) AS residence_id, split_part(f.series, '|', 2) AS measure,
  f.value_forecast AS forecast, f.value_lower AS lower, f.value_upper AS upper, 'ai_forecast' AS method
FROM ai_forecast(
  observed => TABLE(
    SELECT o.month, concat(o.residence_id, '|', x.measure) AS series, x.value
    FROM ({obs}) o
    LATERAL VIEW stack(2, 'revenue', o.revenue, 'ebitda', o.ebitda) x AS measure, value),
  horizon => '2028-07-01',  -- exclusive end: last forecast month = Jun 2028
  time_col => 'month',
  value_col => 'value',
  group_col => 'series',
  prediction_interval_width => 0.8,
  frequency => 'MS',
  seed => 42
) f
WHERE CAST(f.month AS DATE) BETWEEN DATE'{HORIZON_START}' AND DATE'{HORIZON_END}'"""
    try:
        r.sql(ai_sql, "fact_forecast_ai (ai_forecast)")
    except RuntimeError as e:
        # Fallback: seasonal-naive x trailing-12-month growth. Recorded in docs/DECISIONS.md if used.
        print(f"  ai_forecast unavailable, using seasonal-trend fallback: {str(e)[:300]}")
        fb = f"""
CREATE OR REPLACE TABLE {fq}.fact_forecast_ai
COMMENT 'Statistical baseline (fallback: same month last year x trailing 12-month growth, +/-6% band). method = seasonal_trend.'
AS
WITH o AS ({obs}),
g AS (
  SELECT residence_id,
    SUM(CASE WHEN month > add_months(DATE'{ACTUAL_END}', -12) THEN revenue END)
      / SUM(CASE WHEN month <= add_months(DATE'{ACTUAL_END}', -12) AND month > add_months(DATE'{ACTUAL_END}', -24) THEN revenue END) AS g_rev,
    SUM(CASE WHEN month > add_months(DATE'{ACTUAL_END}', -12) THEN ebitda END)
      / SUM(CASE WHEN month <= add_months(DATE'{ACTUAL_END}', -12) AND month > add_months(DATE'{ACTUAL_END}', -24) THEN ebitda END) AS g_ebitda
  FROM o GROUP BY residence_id),
h AS (
  SELECT m.month, o.residence_id,
    CAST(ceil(months_between(m.month, DATE'{ACTUAL_END}') / 12.0) AS INT) AS yrs,
    o.revenue, o.ebitda
  FROM {fq}.dim_month m
  JOIN o ON month(o.month) = month(m.month) AND o.month > add_months(DATE'{ACTUAL_END}', -12)
  WHERE NOT m.is_actual)
SELECT h.month, h.residence_id, x.measure, x.forecast, x.forecast * 0.94 AS lower, x.forecast * 1.06 AS upper,
  'seasonal_trend' AS method
FROM h JOIN g USING (residence_id)
LATERAL VIEW stack(2, 'revenue', h.revenue * pow(g.g_rev, h.yrs), 'ebitda', h.ebitda * pow(g.g_ebitda, h.yrs)) x AS measure, forecast"""
        r.sql(fb, "fact_forecast_ai (fallback)")


# ----------------------------------------------------------------------------------------------
# Step: extras (guardrail parameters + leading indicators for the agents)
# ----------------------------------------------------------------------------------------------
LEAD_START = "2026-07-01"
LEAD_END = "2026-11-16"
CRP_DROP_FROM = "2026-10-26"      # one hospital's discharge referrals stop (week of 26 Oct)
KLG_CREEP_FROM = "2026-10-19"     # agency creep over the last 4 weeks
LGV_CLUSTER_FROM = "2026-10-12"   # palliative / planned departures build up (Feb-Mar 2027 cluster)

# residence_id: (care_min_target, rn_min_target, rn_share_pct). Sector averages are 215 / 44;
# targets differ by resident acuity. Base plan delivers 215 min everywhere (see build.py drivers).
GUARDRAIL_TARGETS = {
    "LGV": (211.0, 44.0, 21.0),
    "CRP": (212.0, 44.5, 21.0),
    "KLG": (209.0, 43.5, 20.8),
    "SLB": (210.0, 44.0, 21.2),
    "NBR": (213.0, 44.5, 21.0),
}
PARAM_GROUP = [
    ("fte_hours_pm", 152.0, "Employed hours per FTE per month (38 h/week)"),
    ("capacity_slack_pct", 1.5, "Spare employed care capacity above the Base plan, %"),
    ("liquidity_floor_pct_rad", 20.0, "Liquidity floor (board policy): group cash as a % of the group RAD liability"),
]
# Normal enquiry source mix (shares of enquiries). Family / word of mouth takes the rounding remainder.
SOURCES = [("Hospital discharge", 0.40), ("GP / specialist", 0.13), ("Online", 0.16),
           ("My Aged Care", 0.10), ("Family / word of mouth", 0.21)]


def extras_statements(fq: str):
    st = []
    g_rows = ", ".join(f"('{k}', {a}, {b}, {c})" for k, (a, b, c) in GUARDRAIL_TARGETS.items())
    st.append(("dim_home_guardrail", f"""
CREATE OR REPLACE TABLE {fq}.dim_home_guardrail
COMMENT 'Per-home care-minute targets (minutes per resident per day, total and RN) set from resident acuity; rn_share_pct = RN share of delivered care minutes. A month breaches if delivered minutes < care_min_target or RN minutes < rn_min_target.'
AS SELECT CAST(residence_id AS STRING) AS residence_id, CAST(care_min_target AS DOUBLE) AS care_min_target,
  CAST(rn_min_target AS DOUBLE) AS rn_min_target, CAST(rn_share_pct AS DOUBLE) AS rn_share_pct
FROM VALUES {g_rows} AS t(residence_id, care_min_target, rn_min_target, rn_share_pct)"""))
    p_rows = ", ".join(f"('{k}', {v}, '{l}')" for k, v, l in PARAM_GROUP)
    st.append(("param_group", f"""
CREATE OR REPLACE TABLE {fq}.param_group
COMMENT 'Group-level planning parameters (employed hours per FTE, capacity slack, liquidity floor - board policy, not a regulation).'
AS SELECT CAST(key AS STRING) AS key, CAST(value AS DOUBLE) AS value, CAST(label AS STRING) AS label
FROM VALUES {p_rows} AS t(key, value, label)"""))

    nz = lambda tag: noise(tag, key="residence_id, '|', CAST(day AS STRING)")
    st.append(("fact_leading_daily", f"""
CREATE OR REPLACE TABLE {fq}.fact_leading_daily
COMMENT 'Daily leading indicators per home ({LEAD_START} to {LEAD_END}): enquiries, tours, admissions, hospital referrals, agency shifts booked, open (unfilled) shifts, residents expected to depart within 90 days. Deterministic.'
AS
WITH d AS (SELECT explode(sequence(DATE'{LEAD_START}', DATE'{LEAD_END}', INTERVAL 1 DAY)) AS day),
drv AS (
  SELECT month, residence_id,
    MAX(CASE WHEN driver_id = 'agency_share_pct' THEN value END) AS agency_share_pct,
    MAX(CASE WHEN driver_id = 'occupancy_pct' THEN value END) AS occupancy_pct
  FROM (SELECT month, residence_id, driver_id, value FROM {fq}.fact_actual_drivers
        UNION ALL SELECT month, residence_id, driver_id, value FROM {fq}.driver_plan_base)
  WHERE driver_id IN ('agency_share_pct', 'occupancy_pct')
  GROUP BY month, residence_id),
h AS (
  SELECT d.day, r.residence_id, r.beds, dayofweek(d.day) IN (1, 7) AS weekend,
    x.agency_share_pct, x.occupancy_pct,
    CASE WHEN r.residence_id = 'CRP' AND d.day >= DATE'{CRP_DROP_FROM}' THEN 0.70 ELSE 1.0 END AS crp_drop,
    CASE WHEN r.residence_id = 'KLG' AND d.day >= DATE'{KLG_CREEP_FROM}'
         THEN least(1.0, (datediff(d.day, DATE'{KLG_CREEP_FROM}') + 1) / 28.0) ELSE 0.0 END AS klg_ramp,
    CASE WHEN r.residence_id = 'LGV' AND d.day >= DATE'{LGV_CLUSTER_FROM}'
         THEN least(1.0, (datediff(d.day, DATE'{LGV_CLUSTER_FROM}') + 1) / 28.0) ELSE 0.0 END AS lgv_ramp
  FROM d CROSS JOIN {fq}.dim_residence r
  JOIN drv x ON x.residence_id = r.residence_id AND x.month = trunc(d.day, 'MM')),
rt AS (
  SELECT h.*,
    h.beds / 100.0 * CASE WHEN weekend THEN 1.2 ELSE 3.0 END * crp_drop AS r_enq,
    h.beds / 100.0 * CASE WHEN weekend THEN 0.3 ELSE 0.9 END * crp_drop AS r_tour,
    h.beds * h.occupancy_pct / 100.0 * 0.03 / 30.4 AS r_adm,
    h.beds / 100.0 * CASE WHEN weekend THEN 0.6 ELSE 1.4 END * crp_drop AS r_ref,
    h.beds * h.occupancy_pct / 100.0 * 215.0 / 60.0 / 8.0 * h.agency_share_pct / 100.0 * (1 + 0.40 * klg_ramp) AS r_ag,
    (1.0 + h.beds / 100.0) * (1 + 0.6 * klg_ramp) AS r_open,
    greatest(1.0, h.beds / 50.0) + 4.5 * lgv_ramp AS r_dep
  FROM h)
SELECT day, residence_id,
  CAST(greatest(0, floor(r_enq + sqrt(r_enq) * 0.6 * {nz('enq')} + ({nz('enq_u')} + 1) / 2.0)) AS INT) AS enquiries,
  CAST(greatest(0, floor(r_tour + sqrt(r_tour) * 0.6 * {nz('tour')} + ({nz('tour_u')} + 1) / 2.0)) AS INT) AS tours,
  CAST(CASE WHEN ({nz('adm')} + 1) / 2.0 < r_adm THEN 1 ELSE 0 END AS INT) AS admissions,
  CAST(greatest(0, floor(r_ref + sqrt(r_ref) * 0.6 * {nz('hosp')} + ({nz('hosp_u')} + 1) / 2.0)) AS INT) AS hospital_referrals,
  CAST(greatest(0, floor(r_ag + sqrt(r_ag) * 0.5 * {nz('ag')} + ({nz('ag_u')} + 1) / 2.0)) AS INT) AS agency_shifts,
  CAST(greatest(0, floor(r_open + sqrt(r_open) * 0.5 * {nz('open')} + ({nz('open_u')} + 1) / 2.0)) AS INT) AS open_shifts,
  CAST(greatest(0, round(r_dep + 0.45 * {nz('dep')})) AS INT) AS expected_departures_90d
FROM rt"""))

    # Weekly enquiries by source: totals = the daily table (full Mon-Sun weeks only); at CRP the drop is
    # concentrated in Hospital discharge (that source falls to ~25% of normal, others unchanged).
    hosp = SOURCES[0][1]
    share_exprs = []
    for name, sh in SOURCES[:-1]:
        if name == "Hospital discharge":
            post = f"{hosp} * 0.25 / 0.70"
        else:
            post = f"{sh} / 0.70"
        share_exprs.append(
            (name, f"(CASE WHEN residence_id = 'CRP' AND week >= DATE'{CRP_DROP_FROM}' THEN {post} ELSE {sh} END)"
                   f" * (1 + 0.08 * {noise('src_' + name[:4], key=chr(39) + name + chr(39) + ", '|', residence_id, '|', CAST(week AS STRING)")})"))
    cols = ",\n    ".join(f"CAST(round(total * {e}) AS INT) AS s{i}" for i, (_, e) in enumerate(share_exprs))
    stack_args = ", ".join(f"'{n}', s{i}" for i, (n, _) in enumerate(share_exprs))
    rem = " - ".join(f"s{i}" for i in range(len(share_exprs)))
    st.append(("fact_enquiry_source_weekly", f"""
CREATE OR REPLACE TABLE {fq}.fact_enquiry_source_weekly
COMMENT 'Weekly enquiries by source per home (full Monday weeks). At Coral Pines, Hospital discharge referrals fall from the week of 26 Oct 2026 (one hospital stops referring).'
AS
WITH w AS (
  SELECT date_trunc('WEEK', day) AS week, residence_id, SUM(enquiries) AS total, COUNT(*) AS n_days
  FROM {fq}.fact_leading_daily GROUP BY 1, 2),
s AS (
  SELECT CAST(week AS DATE) AS week, residence_id, total,
    {cols}
  FROM w WHERE n_days = 7)
SELECT week, residence_id, source, CAST(enquiries AS INT) AS enquiries FROM (
  SELECT week, residence_id, stack({len(share_exprs) + 1}, {stack_args},
    '{SOURCES[-1][0]}', CAST(greatest(0, total - {rem}) AS INT)) AS (source, enquiries)
  FROM s)"""))
    return st


def step_extras(r: Runner, fq: str):
    for label, sql in extras_statements(fq):
        r.sql(sql, label)


# ----------------------------------------------------------------------------------------------
# Step: checks
# ----------------------------------------------------------------------------------------------
def step_checks(r: Runner, fq: str):
    objs = ["dim_month", "dim_residence", "dim_account", "dim_driver", "fact_actual_drivers",
            "fact_actual_gl", "fact_budget_gl", "fact_budget_drivers", "driver_plan_base",
            "fact_forecast_ai", "scenario", "scenario_driver_input", "budget_line_input", "input_audit",
            "v_driver_resolved", "v_pl_scenario", "v_bs_scenario", "v_cf_scenario", "v_pl_vs_budget",
            "v_kpi_scenario", "v_bs_check"]
    union = " UNION ALL ".join(f"SELECT '{o}' AS obj, COUNT(*) AS n FROM {fq}.{o}" for o in objs)
    rows, _ = r.sql(union, "row counts", fetch=True)
    print("  row counts:")
    for o, n in rows:
        print(f"    {o:24s} {int(n):>8,d}")

    rows, _ = r.sql(f"""SELECT COUNT(*) AS n, COUNT_IF(NOT balanced) AS off, MAX(abs(out_of_balance)) AS max_abs
                        FROM {fq}.v_bs_check""", "bs check", fetch=True)
    n, off, mx = rows[0]
    print(f"  BS check: {n} scenario-month-home rows, {off} off by > A$1, max |diff| = {float(mx):.6f}")
    if int(off) != 0:
        raise RuntimeError(f"Balance sheet does not balance: {off} rows off by > A$1")

    # Timing of what the app runs after each save (unique predicate defeats the result cache).
    tag = uuid.uuid4().hex[:8]
    for label, q in [
        ("P&L Downside horizon", f"SELECT month, residence_id, account_id, amount FROM {fq}.v_pl_scenario "
                                 f"WHERE scenario_id = 'DOWNSIDE' AND month >= DATE'{HORIZON_START}' AND '{tag}' = '{tag}'"),
        ("BS Downside horizon", f"SELECT month, residence_id, account_id, amount FROM {fq}.v_bs_scenario "
                                f"WHERE scenario_id = 'DOWNSIDE' AND month >= DATE'{HORIZON_START}' AND '{tag}' = '{tag}'"),
        ("CF Downside horizon", f"SELECT month, residence_id, account_id, amount FROM {fq}.v_cf_scenario "
                                f"WHERE scenario_id = 'DOWNSIDE' AND month >= DATE'{HORIZON_START}' AND '{tag}' = '{tag}'"),
    ]:
        rows, secs = r.sql(q, f"timing {label}", fetch=True)
        print(f"  timing {label}: {secs:.2f}s ({len(rows)} rows)")

    # Headline numbers (sanity of the economics), Base, by FY, group
    rows, _ = r.sql(f"""
      SELECT financial_year, ROUND(MEASURE(revenue)/1e6, 2) AS rev_m, ROUND(MEASURE(ebitda)/1e6, 2) AS ebitda_m,
             ROUND(MEASURE(ebitda_margin)*100, 1) AS margin, ROUND(MEASURE(occupancy)*100, 1) AS occ,
             ROUND(MEASURE(labour_cost_pct_revenue)*100, 1) AS labour_pct
      FROM {fq}.mv_pl WHERE scenario = 'Base' GROUP BY financial_year ORDER BY financial_year""",
                    "headline KPIs", fetch=True)
    print("  Base by FY: fy, revenue A$m, EBITDA A$m, margin %, occupancy %, labour % rev")
    for row in rows:
        print("    " + "  ".join(str(x) for x in row))


# ----------------------------------------------------------------------------------------------
# Step: genie
# ----------------------------------------------------------------------------------------------
def hid(tag: str) -> str:
    return hashlib.md5(tag.encode()).hexdigest()


def genie_space_payload(fq: str) -> dict:
    tables = ["dim_account", "dim_residence", "fact_forecast_ai", "mv_pl", "scenario",
              "v_bs_scenario", "v_cf_scenario", "v_driver_resolved", "v_pl_scenario", "v_pl_vs_budget"]
    instructions = "\n".join([
        "Ridgeline Care is an Australian residential aged-care operator with five homes: Laurel Grove, Coral Pines, Kestrel Gardens, Saltbush Bay and Northbrook. All amounts are AUD.",
        "Financial year is the Australian FY: FY27 = 1 Jul 2026 - 30 Jun 2027. 'FY27 YTD' = Jul - Oct 2026. Months are first-of-month dates.",
        "Actuals run Jul 2023 - Oct 2026. Nov 2026 - Jun 2028 is the plan horizon, calculated live from planning drivers per scenario.",
        "SCENARIOS: v_pl_scenario, v_bs_scenario, v_cf_scenario, v_driver_resolved and mv_pl contain a row set per scenario, and actual months repeat identically in every scenario. ALWAYS filter to exactly one scenario (default scenario_id = 'BASE' / scenario = 'Base') unless the user asks to compare scenarios. Scenario ids: BASE, UPSIDE, DOWNSIDE (names Base, Upside, Downside; join table scenario for user-created ones).",
        "For KPIs (revenue, EBITDA, EBITDA margin, occupancy, labour cost % of revenue, YoY growth, budget) prefer the metric view mv_pl with MEASURE(), e.g. SELECT residence, MEASURE(ebitda) FROM mv_pl WHERE scenario = 'Base' AND financial_year = 'FY27' GROUP BY residence. Ratio measures are fractions (0.15 = 15%) - present them as percentages.",
        "P&L lines (v_pl_scenario, v_pl_vs_budget): join dim_account for names. Revenue and expense amounts are positive magnitudes; revenue = sum of accounts with section 'Revenue'. EBITDA and NPBT are pre-computed rows (account_id 'EBITDA', 'NPBT', section 'Subtotal') - never add subtotal rows to other lines. Labour cost = EXP_CARE_WAGES + EXP_AGENCY.",
        "Budget questions: use v_pl_vs_budget (budget exists for FY27 only; actual is NULL after Oct 2026). Variance = actual - budget. For revenue a positive variance is favourable; for expenses a positive variance is unfavourable. When comparing YTD to budget, restrict both to months that have actuals (month <= '2026-10-01').",
        "Balance sheet (v_bs_scenario) amounts are month-end balances: never sum across months, take the last month of the period (e.g. '2027-06-01' for end of FY27). Group totals = sum across homes for one month. RAD = refundable accommodation deposits held (a liability).",
        "Cash flow (v_cf_scenario): flows (CF_OPERATING, CF_RAD_NET, CF_CAPEX, CF_LOAN_REPAY, CF_NET_CHANGE) sum across months; CF_OPENING_CASH / CF_CLOSING_CASH are balances. CF_RAD_IN / CF_RAD_OUT are detail of CF_RAD_NET.",
        "Drivers (v_driver_resolved, horizon months only): percentages are in percent points (93.5 = 93.5%). Group drivers use residence_id 'ALL'. is_override = true where a scenario input replaced the Base plan.",
        "fact_forecast_ai is a statistical baseline (ai_forecast on actuals) for revenue and EBITDA - use it only when asked about the statistical/AI forecast, and say it is a statistical projection, not the plan.",
        "Residence ids: LGV Laurel Grove, CRP Coral Pines, KLG Kestrel Gardens, SLB Saltbush Bay, NBR Northbrook. If a question is ambiguous about scenario or period, state the assumption you made (Base, latest FY).",
    ])
    examples = [
        ("Monthly revenue and EBITDA trend for the group (actuals)",
         f"SELECT month, MEASURE(revenue) AS revenue, MEASURE(ebitda) AS ebitda, MEASURE(ebitda_margin) AS ebitda_margin\nFROM {fq}.mv_pl\nWHERE scenario = 'Base' AND period_type = 'Actual'\nGROUP BY month ORDER BY month"),
        ("Revenue growth year on year by residence for FY26",
         f"SELECT residence, MEASURE(revenue) AS revenue, MEASURE(revenue_prior_year) AS revenue_prior_year, MEASURE(revenue_yoy_pct) AS revenue_yoy_pct\nFROM {fq}.mv_pl\nWHERE scenario = 'Base' AND financial_year = 'FY26'\nGROUP BY residence ORDER BY revenue_yoy_pct DESC"),
        ("How is EBITDA tracking against budget FY27 year to date by residence?",
         f"SELECT r.residence_name, SUM(b.actual) AS actual_ebitda, SUM(b.budget) AS budget_ebitda, SUM(b.actual) - SUM(b.budget) AS variance\nFROM {fq}.v_pl_vs_budget b JOIN {fq}.dim_residence r ON r.residence_id = b.residence_id\nWHERE b.account_id = 'EBITDA' AND b.month BETWEEN '2026-07-01' AND '2026-10-01'\nGROUP BY r.residence_name ORDER BY variance"),
        ("Compare EBITDA FY27 Base vs Downside by residence",
         f"SELECT r.residence_name,\n  SUM(CASE WHEN p.scenario_id = 'BASE' THEN p.amount END) AS base_ebitda,\n  SUM(CASE WHEN p.scenario_id = 'DOWNSIDE' THEN p.amount END) AS downside_ebitda,\n  SUM(CASE WHEN p.scenario_id = 'DOWNSIDE' THEN p.amount END) - SUM(CASE WHEN p.scenario_id = 'BASE' THEN p.amount END) AS difference\nFROM {fq}.v_pl_scenario p JOIN {fq}.dim_residence r ON r.residence_id = p.residence_id\nWHERE p.account_id = 'EBITDA' AND p.scenario_id IN ('BASE', 'DOWNSIDE') AND p.month BETWEEN '2026-07-01' AND '2027-06-01'\nGROUP BY r.residence_name ORDER BY difference"),
        ("Rank residences by EBITDA margin in FY26",
         f"SELECT residence, MEASURE(revenue) AS revenue, MEASURE(ebitda) AS ebitda, MEASURE(ebitda_margin) AS ebitda_margin\nFROM {fq}.mv_pl\nWHERE scenario = 'Base' AND financial_year = 'FY26'\nGROUP BY residence ORDER BY ebitda_margin DESC"),
        ("What is labour cost as a percentage of revenue by residence FY27 year to date?",
         f"SELECT residence, MEASURE(labour_cost) AS labour_cost, MEASURE(revenue) AS revenue, MEASURE(labour_cost_pct_revenue) AS labour_cost_pct_revenue\nFROM {fq}.mv_pl\nWHERE scenario = 'Base' AND month BETWEEN '2026-07-01' AND '2026-10-01'\nGROUP BY residence ORDER BY labour_cost_pct_revenue DESC"),
        ("Agency premium actual vs budget FY27 YTD by residence",
         f"SELECT r.residence_name, SUM(b.actual) AS actual_agency, SUM(b.budget) AS budget_agency, SUM(b.actual) - SUM(b.budget) AS over_budget\nFROM {fq}.v_pl_vs_budget b JOIN {fq}.dim_residence r ON r.residence_id = b.residence_id\nWHERE b.account_id = 'EXP_AGENCY' AND b.month BETWEEN '2026-07-01' AND '2026-10-01'\nGROUP BY r.residence_name ORDER BY over_budget DESC"),
        ("Closing cash and RAD liability at the end of FY27 by scenario",
         f"SELECT s.scenario_name,\n  SUM(CASE WHEN b.account_id = 'BS_CASH' THEN b.amount END) AS closing_cash,\n  SUM(CASE WHEN b.account_id = 'BS_RAD' THEN b.amount END) AS rad_liability\nFROM {fq}.v_bs_scenario b JOIN {fq}.scenario s ON s.scenario_id = b.scenario_id\nWHERE b.month = '2027-06-01'\nGROUP BY s.scenario_name ORDER BY s.scenario_name"),
        ("Occupancy by residence by month for the last 12 months of actuals",
         f"SELECT month, residence, MEASURE(occupancy) AS occupancy\nFROM {fq}.mv_pl\nWHERE scenario = 'Base' AND month BETWEEN '2025-11-01' AND '2026-10-01'\nGROUP BY month, residence ORDER BY month, residence"),
    ]
    samples = [
        "Compare EBITDA FY27 Base vs Downside by residence",
        "Which residence is furthest over budget on agency costs this financial year?",
        "How has occupancy trended over the last 12 months?",
        "What is closing cash at June 2027 under each scenario?",
        "Rank residences by EBITDA margin in FY26",
    ]
    benchmarks = [
        ("What was total group revenue in FY26?",
         f"SELECT MEASURE(revenue) AS revenue FROM {fq}.mv_pl WHERE scenario = 'Base' AND financial_year = 'FY26'"),
        ("What was group EBITDA in FY25?",
         f"SELECT MEASURE(ebitda) AS ebitda FROM {fq}.mv_pl WHERE scenario = 'Base' AND financial_year = 'FY25'"),
        ("What is total FY27 EBITDA under the Downside scenario?",
         f"SELECT MEASURE(ebitda) AS ebitda FROM {fq}.mv_pl WHERE scenario = 'Downside' AND financial_year = 'FY27'"),
    ]
    space = {
        "version": 2,
        "config": {"sample_questions": sorted(
            [{"id": hid("sample:" + q), "question": [q]} for q in samples], key=lambda x: x["id"])},
        "data_sources": {"tables": [{"identifier": f"{fq}.{t}"} for t in sorted(tables)]},
        "instructions": {
            "text_instructions": [{"id": hid("text:main"), "content": [instructions]}],
            "example_question_sqls": sorted(
                [{"id": hid("esql:" + q), "question": [q], "sql": [s]} for q, s in examples], key=lambda x: x["id"]),
        },
        "benchmarks": {"questions": sorted(
            [{"id": hid("bench:" + q), "question": [q], "answer": [{"format": "SQL", "content": [s]}]}
             for q, s in benchmarks], key=lambda x: x["id"])},
    }
    return space


def step_genie(r: Runner, fq: str, warehouse_id: str, space_id_hint: str):
    w = r.w
    me = w.current_user.me().user_name
    parent = f"/Workspace/Users/{me}/finance-planner"
    w.workspace.mkdirs(parent)
    body = {
        "title": GENIE_TITLE,
        "description": "Ask finance questions about Ridgeline Care: P&L, budget variance, scenarios "
                       "(Base / Upside / Downside), balance sheet, cash flow and drivers. Numbers come from "
                       "the same governed views the CFO Planner app uses.",
        "warehouse_id": warehouse_id,
        "serialized_space": json.dumps(genie_space_payload(fq)),
    }

    # Find an existing space: explicit id > id stored in app_config > same title in the workspace.
    space_id = space_id_hint or None
    if not space_id:
        try:
            rows, _ = r.sql(f"SELECT value FROM {fq}.app_config WHERE key = 'genie_space_id'", "read app_config", fetch=True)
            space_id = rows[0][0] if rows else None
        except RuntimeError:
            space_id = None
    if space_id:
        try:
            w.api_client.do("GET", f"/api/2.0/genie/spaces/{space_id}")
        except Exception:
            space_id = None
    if not space_id:
        token = None
        while True:
            q = {"page_size": 100}
            if token:
                q["page_token"] = token
            resp = w.api_client.do("GET", "/api/2.0/genie/spaces", query=q)
            for s in resp.get("spaces", []):
                if s.get("title") == GENIE_TITLE:
                    space_id = s["space_id"]
            token = resp.get("next_page_token")
            if space_id or not token:
                break

    if space_id:
        w.api_client.do("PATCH", f"/api/2.0/genie/spaces/{space_id}", body=body)
        print(f"  updated Genie space {space_id}")
    else:
        resp = w.api_client.do("POST", "/api/2.0/genie/spaces", body={**body, "parent_path": parent})
        space_id = resp["space_id"]
        print(f"  created Genie space {space_id}")

    host = w.config.host.rstrip("/")
    r.sql(f"""
CREATE OR REPLACE TABLE {fq}.app_config (key STRING, value STRING)
COMMENT 'Settings the app reads at start-up (genie_space_id etc.). Rewritten by job build_data.'""", "app_config")
    r.sql(f"""
INSERT INTO {fq}.app_config VALUES
  ('genie_space_id', '{space_id}'),
  ('genie_space_url', '{host}/genie/rooms/{space_id}'),
  ('catalog', '{fq.split('.')[0]}'),
  ('schema', '{fq.split('.')[1]}'),
  ('warehouse_id', '{warehouse_id}'),
  ('actuals_end_month', '{ACTUAL_END}'),
  ('horizon_start_month', '{HORIZON_START}'),
  ('horizon_end_month', '{HORIZON_END}'),
  ('built_at', CAST(current_timestamp() AS STRING))""", "app_config rows")
    print(f"GENIE_SPACE_ID={space_id}")
    print(f"GENIE_SPACE_URL={host}/genie/rooms/{space_id}")


# ----------------------------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--step", default="all", choices=["model", "extras", "forecast", "checks", "genie", "all"])
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--schema", default="finance_planner")
    ap.add_argument("--warehouse_id", required=True)
    ap.add_argument("--genie_space_id", default="")
    ap.add_argument("--profile", default=None, help="local runs only; jobs use runtime auth")
    ap.add_argument("--print_sql", action="store_true", help="print the model SQL and exit")
    a = ap.parse_args(argv)

    fq = f"{a.catalog}.{a.schema}"
    if a.print_sql:
        for label, sql in model_statements(fq):
            print(f"-- [{label}]\n{sql.strip()};\n")
        return

    w = WorkspaceClient(profile=a.profile) if a.profile else WorkspaceClient()
    r = Runner(w, a.warehouse_id)
    t0 = time.time()
    steps = ["model", "extras", "forecast", "checks", "genie"] if a.step == "all" else [a.step]
    for s in steps:
        print(f"== step {s} ({fq})", flush=True)
        if s == "model":
            step_model(r, fq)
        elif s == "extras":
            step_extras(r, fq)
        elif s == "forecast":
            step_forecast(r, fq)
        elif s == "checks":
            step_checks(r, fq)
        elif s == "genie":
            step_genie(r, fq, a.warehouse_id, a.genie_space_id.strip())
    print(f"done in {time.time() - t0:.1f}s")


if __name__ == "__main__":
    # spark_python_task passes job parameters as argv; ignore unknown extras defensively
    main(sys.argv[1:])
