#!/usr/bin/env python3
"""Guardrail + liquidity check on the Delta model , for tuning and verification.

  uv run --no-project --with databricks-sdk python setup/guardrail_check.py --profile <profile> --catalog <catalog> --warehouse_id <id>

Scenarios checked: every scenario in v_drivers_wide (BASE, UPSIDE, DOWNSIDE, ...), plus
  TEST_CRP_AG5      BASE with CRP agency_share_pct = 5.0 for Jan-Jun 2027, no hires
  UPSIDE_HIRED      UPSIDE plus the hired_fte rows that lakebase_seed.py seeds for UPSIDE
Formulas:
  H = OBD x care_minutes_prd / 60;  s = agency_share_pct / 100
  E = H_base x (1 - s_base) x (1 + capacity_slack_pct / 100) + hired_fte x fte_hours_pm
  delivered hours = min(H, E / (1 - s)); delivered minutes = delivered hours x 60 / OBD
  RN minutes = delivered minutes x rn_share_pct / 100; breach if below either target.
Liquidity: group cash (sum BS_CASH) vs liquidity_floor_pct_rad x group RAD liability (sum BS_RAD), horizon months.
"""
import argparse
import time

from databricks.sdk import WorkspaceClient

HIRES_SQL = """
-- FTE needed (to 0.5 FTE, rounded up) so UPSIDE delivers its full planned care minutes, per home x month
SELECT 'UPSIDE' AS scenario_id, c.residence_id, c.month, 'hired_fte' AS driver_id,
  ceil(greatest(0.0, c.h * (1 - c.s) - c.e0) / p.fte_h * 2) / 2.0 AS value
FROM {calc} c CROSS JOIN p
WHERE c.scenario_id = 'UPSIDE' AND c.h * (1 - c.s) - c.e0 > 0
"""


def calc_cte(fq: str) -> str:
    return f"""
p AS (SELECT MAX(CASE WHEN key = 'fte_hours_pm' THEN value END) AS fte_h,
             MAX(CASE WHEN key = 'capacity_slack_pct' THEN value END) AS slack,
             MAX(CASE WHEN key = 'liquidity_floor_pct_rad' THEN value END) AS floor_pct
      FROM {fq}.param_group),
b AS (SELECT month, residence_id,
        beds * occupancy_pct / 100.0 * days * care_minutes_prd / 60.0 AS h_base,
        agency_share_pct / 100.0 AS s_base
      FROM {fq}.driver_plan_base_wide),
s AS (
  SELECT scenario_id, month, residence_id, beds * occupancy_pct / 100.0 * days AS obd, care_minutes_prd,
         agency_share_pct / 100.0 AS s
  FROM {fq}.v_drivers_wide
  UNION ALL
  SELECT 'TEST_CRP_AG5', month, residence_id, beds * occupancy_pct / 100.0 * days, care_minutes_prd,
         CASE WHEN residence_id = 'CRP' AND month BETWEEN DATE'2027-01-01' AND DATE'2027-06-01' THEN 0.05
              ELSE agency_share_pct / 100.0 END
  FROM {fq}.v_drivers_wide WHERE scenario_id = 'BASE'
  UNION ALL
  SELECT 'UPSIDE_HIRED', month, residence_id, beds * occupancy_pct / 100.0 * days, care_minutes_prd,
         agency_share_pct / 100.0
  FROM {fq}.v_drivers_wide WHERE scenario_id = 'UPSIDE'),
c0 AS (
  SELECT s.*, s.obd * s.care_minutes_prd / 60.0 AS h,
         b.h_base * (1 - b.s_base) * (1 + p.slack / 100.0) AS e0
  FROM s JOIN b ON b.month = s.month AND b.residence_id = s.residence_id CROSS JOIN p)"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile", default=None)
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--schema", default="finance_planner")
    ap.add_argument("--warehouse_id", required=True)
    a = ap.parse_args()
    fq = f"{a.catalog}.{a.schema}"
    w = WorkspaceClient(profile=a.profile)

    def q(sql):
        r = w.statement_execution.execute_statement(statement=sql, warehouse_id=a.warehouse_id, wait_timeout="50s")
        while r.status.state.value in ("PENDING", "RUNNING"):
            time.sleep(1)
            r = w.statement_execution.get_statement(r.statement_id)
        if r.status.state.value != "SUCCEEDED":
            raise RuntimeError(r.status.error.message)
        cols = [c.name for c in r.manifest.schema.columns]
        return cols, (r.result.data_array or [])

    def show(title, sql):
        cols, rows = q(sql)
        print(f"\n== {title}")
        print("  " + " | ".join(cols))
        for row in rows:
            print("  " + " | ".join("" if v is None else str(v) for v in row))
        return rows

    hires = f"WITH {calc_cte(fq)}\n" + HIRES_SQL.format(calc="c0")
    full = f"""
WITH {calc_cte(fq)},
hires AS ({HIRES_SQL.format(calc='c0')}),
c AS (
  SELECT c0.*, COALESCE(hh.value, 0.0) AS hired_fte, c0.e0 + COALESCE(hh.value, 0.0) * p.fte_h AS e
  FROM c0 CROSS JOIN p
  LEFT JOIN hires hh ON c0.scenario_id = 'UPSIDE_HIRED' AND hh.residence_id = c0.residence_id AND hh.month = c0.month),
d AS (
  SELECT c.*, least(c.h, c.e / (1 - c.s)) * 60.0 / c.obd AS dmin, g.care_min_target, g.rn_min_target, g.rn_share_pct
  FROM c JOIN {fq}.dim_home_guardrail g ON g.residence_id = c.residence_id)
SELECT scenario_id, residence_id,
  ROUND(MIN(care_minutes_prd), 1) AS plan_min, MAX(care_min_target) AS tgt, MAX(rn_min_target) AS rn_tgt,
  ROUND(MIN(dmin), 1) AS min_delivered, ROUND(MIN(dmin * rn_share_pct / 100.0), 2) AS min_rn,
  ROUND(MIN(dmin) - MAX(care_min_target), 1) AS min_hdrm_total, ROUND(MIN(dmin * rn_share_pct / 100.0) - MAX(rn_min_target), 2) AS min_hdrm_rn,
  COUNT_IF(dmin < care_min_target OR dmin * rn_share_pct / 100.0 < rn_min_target) AS breach_months,
  concat_ws(',', array_sort(collect_list(CASE WHEN dmin < care_min_target OR dmin * rn_share_pct / 100.0 < rn_min_target
       THEN date_format(month, 'yyyy-MM') END))) AS breached
FROM d GROUP BY scenario_id, residence_id ORDER BY scenario_id, residence_id"""
    show("Guardrails per scenario x home (horizon Nov 2026 - Jun 2028)", full)
    show("CRP agency 5% test, Jan-Jun 2027 detail", f"""
WITH {calc_cte(fq)},
d AS (SELECT c0.*, least(c0.h, c0.e0 / (1 - c0.s)) * 60.0 / c0.obd AS dmin FROM c0)
SELECT date_format(d.month, 'yyyy-MM') AS month, ROUND(d.s * 100, 1) AS agency_pct, ROUND(d.dmin, 1) AS delivered_min,
  g.care_min_target AS tgt, ROUND(d.dmin * g.rn_share_pct / 100.0, 2) AS rn_min, g.rn_min_target AS rn_tgt
FROM d JOIN {fq}.dim_home_guardrail g ON g.residence_id = d.residence_id
WHERE d.scenario_id = 'TEST_CRP_AG5' AND d.residence_id = 'CRP' AND d.month BETWEEN DATE'2027-01-01' AND DATE'2027-06-01'
ORDER BY d.month""")
    show("UPSIDE hires seeded by lakebase_seed.py (hired_fte rows): per home, months, min/max FTE", f"""
SELECT residence_id, COUNT(*) AS months, MIN(value) AS min_fte, MAX(value) AS max_fte, ROUND(AVG(value), 1) AS avg_fte
FROM ({hires}) GROUP BY residence_id ORDER BY residence_id""")
    show("Liquidity: group cash vs floor (horizon months)", f"""
WITH p AS (SELECT value AS floor_pct FROM {fq}.param_group WHERE key = 'liquidity_floor_pct_rad'),
g AS (SELECT scenario_id, month, SUM(CASE WHEN account_id = 'BS_CASH' THEN amount END) AS cash,
             SUM(CASE WHEN account_id = 'BS_RAD' THEN amount END) AS rad
      FROM {fq}.v_bs_scenario WHERE month >= DATE'2026-11-01' GROUP BY scenario_id, month),
h AS (SELECT g.*, p.floor_pct / 100.0 * g.rad AS floor_amt FROM g CROSS JOIN p)
SELECT scenario_id,
  ROUND(MIN((cash - floor_amt) / floor_amt) * 100, 1) AS min_headroom_pct,
  ROUND(MIN(cash - floor_amt) / 1e6, 2) AS min_headroom_am,
  date_format(min_by(month, (cash - floor_amt) / floor_amt), 'yyyy-MM') AS tightest_month,
  date_format(min_by(month, cash), 'yyyy-MM') AS lowest_cash_month, ROUND(MIN(cash) / 1e6, 2) AS lowest_cash_am
FROM h GROUP BY scenario_id ORDER BY scenario_id""")


if __name__ == "__main__":
    main()
