// Ridgeline plan engine: a TypeScript port of calc_sql() in data/build.py.
// One deterministic model used by the browser (instant recalculation) and the server (agents).
// Gate: matches v_pl_scenario / v_bs_scenario / v_cf_scenario within A$1 (scripts/verify-engine.ts).

export const SUPPLEMENT_PD = 60.5;
export const PPE_PER_BED = 650_000;
export const BUILDING_SHARE = 0.4;

export const RES_DRIVERS = [
  'occupancy_pct', 'anacc_rate_pd', 'bdf_rate_pd', 'dap_share_pct', 'dap_rate_pd',
  'addl_services_pd', 'care_minutes_prd', 'wage_rate_ph', 'oncost_pct', 'agency_share_pct',
  'agency_premium_pct', 'catering_pd', 'property_fixed_pm', 'rad_share_pct', 'avg_rad',
  'resident_turnover_pct_pm', 'debtor_days', 'creditor_days', 'capex_pm',
] as const;
export const GROUP_DRIVERS = ['admin_fixed_pm', 'loan_repay_pm', 'interest_rate_pct'] as const;
/** App-only driver (not in the SQL model): extra employed FTE in that month. Affects guardrails only. */
export const EXTRA_DRIVERS = ['hired_fte'] as const;
export type DriverId = (typeof RES_DRIVERS)[number] | (typeof GROUP_DRIVERS)[number] | (typeof EXTRA_DRIVERS)[number];
export const ALL_DRIVERS: DriverId[] = [...RES_DRIVERS, ...GROUP_DRIVERS, ...EXTRA_DRIVERS];
export const isGroupDriver = (d: string) => (GROUP_DRIVERS as readonly string[]).includes(d);

export const PL_ACCOUNTS = [
  'REV_ANACC', 'REV_BDF', 'REV_DAP', 'REV_ADDL', 'REV_OTHER', 'EXP_CARE_WAGES',
  'EXP_AGENCY', 'EXP_CATERING', 'EXP_PROPERTY', 'EXP_ADMIN', 'DEP', 'INT',
] as const;
export type PlAccount = (typeof PL_ACCOUNTS)[number];

export type Drivers = Record<DriverId, number>;

export interface Month { month: string; fyYear: number; fy: string; days: number; isActual: boolean; label: string; fyMonth: number }
export interface Residence { id: string; name: string; beds: number; sort: number }
export interface Account { id: string; name: string; statement: 'PL' | 'BS' | 'CF'; section: string; order: number; sign: number }
export interface DriverDim { id: string; name: string; unit: string; level: 'residence' | 'group'; min: number; max: number; step: number; sort: number }
export interface HomeState {
  residence_id: string; cum_capex_prev: number; cash_prev: number; rec_prev: number; pay_prev: number;
  residents_prev: number; rad_prev: number; ppe_prev: number; loan_prev: number; equity_prev: number;
}
/** One row of driver_plan_base_wide (Base plan drivers for a horizon month x home). */
export interface PlanRow extends Drivers { month: string; residence_id: string; days: number; fy_year: number; beds: number; bed_share: number }

/** Output of the three-way engine, same columns as calc_actual / v_calc_horizon. */
export interface CalcRow {
  month: string; residence_id: string; beds: number; days: number; occupancy_pct: number; obd: number;
  residents: number; care_hours: number;
  rev_anacc: number; rev_bdf: number; rev_dap: number; rev_addl: number; rev_other: number;
  exp_care_wages: number; exp_agency: number; exp_catering: number; exp_property: number; exp_admin: number;
  dep: number; intr: number; revenue: number; ebitda: number; npbt: number;
  cash: number; rec: number; ppe: number; rad: number; pay: number; loan: number; equity: number;
  cash_opening: number; cf_operating: number; cf_rad_net: number; rad_in: number; rad_out: number;
  cf_capex: number; cf_loan_repay: number; cf_net: number; cum_capex: number;
}

export interface GuardrailHome { residence_id: string; care_min_target: number; rn_min_target: number; rn_share_pct: number }
export interface GuardrailParams { fte_hours_pm: number; capacity_slack_pct: number; liquidity_floor_pct_rad: number }

export interface Bootstrap {
  months: Month[];
  residences: Residence[];
  accounts: Account[];
  drivers: DriverDim[];
  planBase: PlanRow[];
  state: HomeState[];
  actual: CalcRow[];
  actualDrivers: PlanRow[];
  budgetGl: { month: string; residence_id: string; account_id: string; amount: number }[];
  budgetDrivers: { month: string; residence_id: string; driver_id: string; value: number }[];
  guardrailHomes: GuardrailHome[];
  guardrailParams: GuardrailParams;
  forecast: { month: string; residence_id: string; measure: string; forecast: number; lower: number; upper: number }[];
  config: Record<string, string>;
}

export interface Scenario {
  scenario_id: string; scenario_name: string; base_scenario_id: string | null; description: string | null;
  status: 'Draft' | 'Submitted' | 'Approved'; updated_by?: string | null; updated_at?: string | null;
}
export interface DriverInput { scenario_id: string; residence_id: string; month: string | null; driver_id: string; value: number; updated_at?: string | null; updated_by?: string | null }
export interface LineInput { scenario_id: string; residence_id: string; month: string; account_id: string; amount: number; note?: string | null }

export interface PlanState { scenarios: Scenario[]; driverInputs: DriverInput[]; lineInputs: LineInput[] }

export const key = (month: string, home: string) => `${month}|${home}`;

// ------------------------------------------------------------------------------------------
// Driver resolution (same priority rules as resolved_wide_sql)
//   prio = level*4 + (month NULL ? 2 : 0) + (residence ALL ? 1 : 0); lowest wins, latest updated_at breaks ties
//   level 0 = the scenario, 1 = its base_scenario_id (if not itself / BASE), 2 = BASE overrides
// ------------------------------------------------------------------------------------------
export interface ResolvedRow { drivers: Drivers; overridden: Set<DriverId>; plan: PlanRow }

export function resolveDrivers(boot: Bootstrap, state: PlanState, scenarioId: string): Map<string, ResolvedRow> {
  const sc = state.scenarios.find((s) => s.scenario_id === scenarioId);
  const chain: { id: string; lvl: number }[] = [{ id: scenarioId, lvl: 0 }];
  if (sc?.base_scenario_id && sc.base_scenario_id !== scenarioId && sc.base_scenario_id !== 'BASE') chain.push({ id: sc.base_scenario_id, lvl: 1 });
  if (scenarioId !== 'BASE') chain.push({ id: 'BASE', lvl: 2 });
  const lvlOf = new Map(chain.map((c) => [c.id, c.lvl]));

  // best override per (month|home|driver)
  const best = new Map<string, { prio: number; at: string; value: number }>();
  const horizon = boot.months.filter((m) => !m.isActual).map((m) => m.month);
  const homes = boot.residences.map((r) => r.id);
  for (const i of state.driverInputs) {
    const lvl = lvlOf.get(i.scenario_id);
    if (lvl === undefined || i.value === null || i.value === undefined || Number.isNaN(i.value)) continue;
    const grp = isGroupDriver(i.driver_id);
    if (grp && i.residence_id !== 'ALL') continue;
    const prio = lvl * 4 + (i.month ? 0 : 2) + (i.residence_id === 'ALL' ? 1 : 0);
    const ms = i.month ? [i.month] : horizon;
    const hs = i.residence_id === 'ALL' ? homes : [i.residence_id];
    for (const m of ms) for (const h of hs) {
      const k = `${m}|${h}|${i.driver_id}`;
      const cur = best.get(k);
      const at = i.updated_at ?? '';
      if (!cur || prio < cur.prio || (prio === cur.prio && at > cur.at)) best.set(k, { prio, at, value: Number(i.value) });
    }
  }
  const out = new Map<string, ResolvedRow>();
  for (const p of boot.planBase) {
    const d = {} as Drivers;
    const ov = new Set<DriverId>();
    for (const id of ALL_DRIVERS) {
      const b = best.get(`${p.month}|${p.residence_id}|${id}`);
      const baseVal = id === 'hired_fte' ? 0 : Number(p[id]);
      d[id] = b ? b.value : baseVal;
      if (b) ov.add(id);
    }
    out.set(key(p.month, p.residence_id), { drivers: d, overridden: ov, plan: p });
  }
  return out;
}

// ------------------------------------------------------------------------------------------
// Three-way engine for the horizon (driver model P&L + line inputs -> BS and CF)
// ------------------------------------------------------------------------------------------
export function lineAdjustments(boot: Bootstrap, state: PlanState, scenarioId: string): Map<string, Partial<Record<PlAccount, number>>> {
  const totalBeds = boot.residences.reduce((a, r) => a + r.beds, 0);
  const out = new Map<string, Partial<Record<PlAccount, number>>>();
  for (const i of state.lineInputs) {
    if (i.scenario_id !== scenarioId || i.amount === null || !(PL_ACCOUNTS as readonly string[]).includes(i.account_id)) continue;
    const homes = i.residence_id === 'ALL' ? boot.residences : boot.residences.filter((r) => r.id === i.residence_id);
    for (const r of homes) {
      const k = key(i.month, r.id);
      const share = i.residence_id === 'ALL' ? r.beds / totalBeds : 1;
      const cur = out.get(k) ?? {};
      const a = i.account_id as PlAccount;
      cur[a] = (cur[a] ?? 0) + Number(i.amount) * share;
      out.set(k, cur);
    }
  }
  return out;
}

export function plLines(d: Drivers, p: { beds: number; days: number; fy_year: number; bed_share: number }, cumCapex: number, loanOpen: number) {
  const obd = (p.beds * d.occupancy_pct) / 100 * p.days;
  const careHours = (obd * d.care_minutes_prd) / 60;
  const emp = d.wage_rate_ph * (1 + d.oncost_pct / 100);
  return {
    obd, careHours, emp,
    REV_ANACC: obd * d.anacc_rate_pd,
    REV_BDF: obd * d.bdf_rate_pd,
    REV_DAP: (obd * d.dap_share_pct) / 100 * d.dap_rate_pd,
    REV_ADDL: obd * d.addl_services_pd,
    REV_OTHER: (obd * Math.max(0, 100 - d.rad_share_pct - d.dap_share_pct)) / 100 * SUPPLEMENT_PD * Math.pow(1.025, p.fy_year - 2024),
    EXP_CARE_WAGES: careHours * emp,
    EXP_AGENCY: (careHours * d.agency_share_pct) / 100 * emp * d.agency_premium_pct / 100,
    EXP_CATERING: obd * d.catering_pd,
    EXP_PROPERTY: d.property_fixed_pm,
    EXP_ADMIN: d.admin_fixed_pm * p.bed_share,
    DEP: (p.beds * PPE_PER_BED * BUILDING_SHARE) / 360 + cumCapex / 120,
    INT: (loanOpen * d.interest_rate_pct) / 100 / 12,
  };
}

export function calcHorizon(boot: Bootstrap, resolved: Map<string, ResolvedRow>, adj: Map<string, Partial<Record<PlAccount, number>>>): CalcRow[] {
  const horizon = boot.months.filter((m) => !m.isActual);
  const rows: CalcRow[] = [];
  for (const st of boot.state) {
    const h = st.residence_id;
    let cumCapexH = 0, cumRepayH = 0, cumNpbt = 0, cumDep = 0;
    let residentsLag = st.residents_prev, recLag = st.rec_prev, payLag = st.pay_prev, radLag = st.rad_prev;
    for (const m of horizon) {
      const r = resolved.get(key(m.month, h));
      if (!r) continue;
      const d = r.drivers, p = r.plan;
      const repay = d.loan_repay_pm * p.bed_share;
      const k = Math.min(d.resident_turnover_pct_pm, 99) / 100;
      cumCapexH += d.capex_pm;
      cumRepayH += repay;
      const cumCapex = st.cum_capex_prev + cumCapexH;
      const loanOpen = st.loan_prev - cumRepayH + repay;
      const L = plLines(d, p, cumCapex, loanOpen);
      const a = adj.get(key(m.month, h)) ?? {};
      const v = (acct: PlAccount) => L[acct] + (a[acct] ?? 0);
      const rev_anacc = v('REV_ANACC'), rev_bdf = v('REV_BDF'), rev_dap = v('REV_DAP'), rev_addl = v('REV_ADDL'), rev_other = v('REV_OTHER');
      const exp_care_wages = v('EXP_CARE_WAGES'), exp_agency = v('EXP_AGENCY'), exp_catering = v('EXP_CATERING'), exp_property = v('EXP_PROPERTY'), exp_admin = v('EXP_ADMIN');
      const dep = v('DEP'), intr = v('INT');
      const revenue = rev_anacc + rev_bdf + rev_dap + rev_addl + rev_other;
      const ebitda = revenue - (exp_care_wages + exp_agency + exp_catering + exp_property + exp_admin);
      const npbt = ebitda - dep - intr;
      const rec = (revenue / p.days) * d.debtor_days;
      const pay = ((exp_agency + exp_catering + exp_property + exp_admin) / p.days) * d.creditor_days;
      const residents = (p.beds * d.occupancy_pct) / 100;
      const radIn = Math.max(0, residentsLag * k + residents - residentsLag) * d.rad_share_pct / 100 * d.avg_rad;
      const rad = (1 - k) * radLag + radIn;
      cumNpbt += npbt; cumDep += dep;
      const cash = st.cash_prev + cumNpbt + cumDep - (rec - st.rec_prev) + (pay - st.pay_prev) + (rad - st.rad_prev) - cumCapexH - cumRepayH;
      const cfOperating = npbt + dep - (rec - recLag) + (pay - payLag);
      const cfRadNet = rad - radLag;
      const cfNet = cfOperating + cfRadNet - d.capex_pm - repay;
      rows.push({
        month: m.month, residence_id: h, beds: p.beds, days: p.days, occupancy_pct: d.occupancy_pct, obd: L.obd,
        residents, care_hours: L.careHours,
        rev_anacc, rev_bdf, rev_dap, rev_addl, rev_other, exp_care_wages, exp_agency, exp_catering, exp_property, exp_admin,
        dep, intr, revenue, ebitda, npbt,
        cash, rec, ppe: st.ppe_prev + cumCapexH - cumDep, rad, pay, loan: loanOpen - repay, equity: st.equity_prev + cumNpbt,
        cash_opening: cash - cfNet, cf_operating: cfOperating, cf_rad_net: cfRadNet, rad_in: radIn, rad_out: cfRadNet - radIn,
        cf_capex: -d.capex_pm, cf_loan_repay: -repay, cf_net: cfNet, cum_capex: cumCapex,
      });
      residentsLag = residents; recLag = rec; payLag = pay; radLag = rad;
    }
  }
  return rows;
}

// ------------------------------------------------------------------------------------------
// Guardrails: care minutes (total + RN) per home and month, and the group liquidity floor
// ------------------------------------------------------------------------------------------
export interface CareCheck {
  month: string; residence_id: string; required_hours: number; capacity_hours: number; delivered_hours: number;
  minutes: number; rn_minutes: number; target: number; rn_target: number; breach: boolean; shortfall_fte: number;
}
export interface LiquidityCheck { month: string; cash: number; rad: number; floor: number; headroom: number; breach: boolean }

export function careChecks(boot: Bootstrap, resolved: Map<string, ResolvedRow>): CareCheck[] {
  const g = new Map(boot.guardrailHomes.map((x) => [x.residence_id, x]));
  const { fte_hours_pm, capacity_slack_pct } = boot.guardrailParams;
  const out: CareCheck[] = [];
  for (const r of resolved.values()) {
    const p = r.plan, d = r.drivers, gh = g.get(p.residence_id);
    if (!gh) continue;
    const obd = (p.beds * d.occupancy_pct) / 100 * p.days;
    const H = (obd * d.care_minutes_prd) / 60;
    const s = Math.min(d.agency_share_pct, 99) / 100;
    const obdBase = (p.beds * Number(p.occupancy_pct)) / 100 * p.days;
    const Hbase = (obdBase * Number(p.care_minutes_prd)) / 60;
    const E = Hbase * (1 - Number(p.agency_share_pct) / 100) * (1 + capacity_slack_pct / 100) + (d.hired_fte ?? 0) * fte_hours_pm;
    const delivered = Math.min(H, E / (1 - s));
    const minutes = obd > 0 ? (delivered * 60) / obd : 0;
    const rn = (minutes * gh.rn_share_pct) / 100;
    // employed hours needed to hit the higher of the two targets at this agency share
    const needMinutes = Math.max(gh.care_min_target, gh.rn_min_target / (gh.rn_share_pct / 100));
    const needHours = (Math.max(needMinutes, d.care_minutes_prd) * obd) / 60;
    const shortfall = Math.max(0, needHours * (1 - s) - E);
    out.push({
      month: p.month, residence_id: p.residence_id, required_hours: H, capacity_hours: E, delivered_hours: delivered,
      minutes, rn_minutes: rn, target: gh.care_min_target, rn_target: gh.rn_min_target,
      breach: minutes < gh.care_min_target - 1e-9 || rn < gh.rn_min_target - 1e-9,
      shortfall_fte: minutes < gh.care_min_target - 1e-9 || rn < gh.rn_min_target - 1e-9 ? shortfall / fte_hours_pm : 0,
    });
  }
  return out.sort((a, b) => (a.month + a.residence_id).localeCompare(b.month + b.residence_id));
}

export function liquidityChecks(boot: Bootstrap, rows: CalcRow[]): LiquidityCheck[] {
  const by = new Map<string, { cash: number; rad: number }>();
  for (const r of rows) {
    const c = by.get(r.month) ?? { cash: 0, rad: 0 };
    c.cash += r.cash; c.rad += r.rad;
    by.set(r.month, c);
  }
  const pct = boot.guardrailParams.liquidity_floor_pct_rad / 100;
  return [...by.entries()].sort().map(([month, c]) => {
    const floor = c.rad * pct;
    return { month, cash: c.cash, rad: c.rad, floor, headroom: c.cash - floor, breach: c.cash < floor };
  });
}

// ------------------------------------------------------------------------------------------
// Full scenario run
// ------------------------------------------------------------------------------------------
export interface ScenarioRun {
  scenarioId: string;
  resolved: Map<string, ResolvedRow>;
  horizon: CalcRow[];
  all: CalcRow[]; // actual + horizon
  care: CareCheck[];
  liquidity: LiquidityCheck[];
}

export function runScenario(boot: Bootstrap, state: PlanState, scenarioId: string): ScenarioRun {
  const resolved = resolveDrivers(boot, state, scenarioId);
  const horizon = calcHorizon(boot, resolved, lineAdjustments(boot, state, scenarioId));
  const all = [...boot.actual, ...horizon];
  return { scenarioId, resolved, horizon, all, care: careChecks(boot, resolved), liquidity: liquidityChecks(boot, all.filter((r) => !isActualMonth(boot, r.month))) };
}

export const isActualMonth = (boot: Bootstrap, month: string) => boot.months.find((m) => m.month === month)?.isActual ?? false;

/** Apply in-memory overrides on top of a plan state (used for optimistic edits, goal seek and the planner). */
export function withOverrides(state: PlanState, extra: DriverInput[], extraLines: LineInput[] = []): PlanState {
  const stamp = '9999-12-31T00:00:00Z';
  const keyOf = (i: DriverInput) => `${i.scenario_id}|${i.residence_id}|${i.month ?? ''}|${i.driver_id}`;
  const lineKey = (i: LineInput) => `${i.scenario_id}|${i.residence_id}|${i.month}|${i.account_id}`;
  const ex = new Map(extra.map((i) => [keyOf(i), { ...i, updated_at: stamp }]));
  const exL = new Map(extraLines.map((i) => [lineKey(i), i]));
  return {
    scenarios: state.scenarios,
    driverInputs: [...state.driverInputs.filter((i) => !ex.has(keyOf(i))), ...ex.values()],
    lineInputs: [...state.lineInputs.filter((i) => !exL.has(lineKey(i))), ...exL.values()],
  };
}
