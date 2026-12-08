// Loads the static engine inputs from Delta once (they only change when the data job re-runs).
import type { Bootstrap, CalcRow, PlanRow } from '../../shared/engine/model';
import { FQ, runSql, type Row } from './sql';

let cache: Promise<Bootstrap> | null = null;
export function getBootstrap(force = false): Promise<Bootstrap> {
  if (!cache || force) cache = load().catch((e) => { cache = null; throw e; });
  return cache;
}

const num = (v: unknown) => (v === null || v === undefined ? NaN : Number(v));
function numRow<T>(r: Row, keepString: string[] = []): T {
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) o[k] = keepString.includes(k) || typeof v !== 'string' ? v : v;
  return o as T;
}

async function safe(statement: string): Promise<Row[]> {
  try { return await runSql(statement); } catch (e) { console.warn('[bootstrap] optional query failed:', (e as Error).message.slice(0, 200)); return []; }
}

async function load(): Promise<Bootstrap> {
  const t0 = Date.now();
  const [months, residences, accounts, drivers, planBase, state, actual, actualDrivers, budgetGl, budgetDrivers, forecast, config, gHomes, gParams] = await Promise.all([
    runSql(`SELECT CAST(month AS STRING) AS month, fy_year, fy, fy_month_num, days, is_actual, month_label FROM ${FQ}.dim_month ORDER BY month`),
    runSql(`SELECT residence_id, residence_name, beds, sort FROM ${FQ}.dim_residence ORDER BY sort`),
    runSql(`SELECT account_id, account_name, statement, section, line_order, sign FROM ${FQ}.dim_account ORDER BY statement, line_order`),
    runSql(`SELECT driver_id, driver_name, unit, level, min, max, step, sort FROM ${FQ}.dim_driver ORDER BY sort`),
    runSql(`SELECT * EXCEPT (month), CAST(month AS STRING) AS month FROM ${FQ}.driver_plan_base_wide ORDER BY month, residence_id`),
    runSql(`SELECT * FROM ${FQ}.calc_state_horizon`),
    runSql(`SELECT * EXCEPT (month), CAST(month AS STRING) AS month FROM ${FQ}.calc_actual ORDER BY month, residence_id`),
    runSql(`SELECT CAST(month AS STRING) AS month, residence_id, driver_id, value FROM ${FQ}.fact_actual_drivers`),
    runSql(`SELECT CAST(month AS STRING) AS month, residence_id, account_id, amount FROM ${FQ}.fact_budget_gl`),
    runSql(`SELECT CAST(month AS STRING) AS month, residence_id, driver_id, value FROM ${FQ}.fact_budget_drivers`),
    safe(`SELECT CAST(month AS STRING) AS month, residence_id, measure, forecast, lower, upper FROM ${FQ}.fact_forecast_ai`),
    safe(`SELECT key, value FROM ${FQ}.app_config`),
    safe(`SELECT residence_id, care_min_target, rn_min_target, rn_share_pct FROM ${FQ}.dim_home_guardrail`),
    safe(`SELECT key, value FROM ${FQ}.param_group`),
  ]);

  // actual drivers long -> wide (used to explain actual-month cells)
  const wide = new Map<string, Record<string, unknown>>();
  for (const d of actualDrivers) {
    const k = `${d.month}|${d.residence_id}`;
    const o = wide.get(k) ?? { month: d.month, residence_id: d.residence_id };
    o[String(d.driver_id)] = num(d.value);
    wide.set(k, o);
  }
  const p = Object.fromEntries(gParams.map((r) => [String(r.key), num(r.value)]));
  const boot: Bootstrap = {
    months: months.map((m) => ({ month: String(m.month), fyYear: num(m.fy_year), fy: String(m.fy), days: num(m.days), isActual: Boolean(m.is_actual), label: String(m.month_label), fyMonth: num(m.fy_month_num) })),
    residences: residences.map((r) => ({ id: String(r.residence_id), name: String(r.residence_name), beds: num(r.beds), sort: num(r.sort) })),
    accounts: accounts.map((a) => ({ id: String(a.account_id), name: String(a.account_name), statement: String(a.statement) as 'PL', section: String(a.section), order: num(a.line_order), sign: num(a.sign) })),
    drivers: drivers.map((d) => ({ id: String(d.driver_id), name: String(d.driver_name), unit: String(d.unit), level: String(d.level) as 'residence', min: num(d.min), max: num(d.max), step: num(d.step), sort: num(d.sort) })),
    planBase: planBase.map((r) => numRow<PlanRow>(r)),
    state: state.map((r) => numRow(r)),
    actual: actual.map((r) => numRow<CalcRow>(r)),
    actualDrivers: [...wide.values()] as unknown as PlanRow[],
    budgetGl: budgetGl.map((b) => ({ month: String(b.month), residence_id: String(b.residence_id), account_id: String(b.account_id), amount: num(b.amount) })),
    budgetDrivers: budgetDrivers.map((b) => ({ month: String(b.month), residence_id: String(b.residence_id), driver_id: String(b.driver_id), value: num(b.value) })),
    guardrailHomes: gHomes.map((g) => ({ residence_id: String(g.residence_id), care_min_target: num(g.care_min_target), rn_min_target: num(g.rn_min_target), rn_share_pct: num(g.rn_share_pct) })),
    guardrailParams: { fte_hours_pm: p.fte_hours_pm ?? 152, capacity_slack_pct: p.capacity_slack_pct ?? 1.5, liquidity_floor_pct_rad: p.liquidity_floor_pct_rad ?? 10 },
    forecast: forecast.map((f) => ({ month: String(f.month), residence_id: String(f.residence_id), measure: String(f.measure), forecast: num(f.forecast), lower: num(f.lower), upper: num(f.upper) })),
    config: Object.fromEntries(config.map((c) => [String(c.key), String(c.value)])),
  };
  console.log(`[bootstrap] loaded in ${Date.now() - t0} ms: ${boot.planBase.length} plan rows, ${boot.actual.length} actual rows, ${boot.guardrailHomes.length} guardrail homes`);
  return boot;
}
