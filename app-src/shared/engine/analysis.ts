// Period aggregation, variance bridge and cell explanations on top of the engine.
import type { Bootstrap, CalcRow, Drivers, PlAccount, ScenarioRun } from './model';

export const PL_LINES: { id: PlAccount | 'REVENUE' | 'EBITDA' | 'NPBT'; name: string; kind: 'rev' | 'exp' | 'sub' | 'below'; col?: keyof CalcRow }[] = [
  { id: 'REV_ANACC', name: 'Care funding (AN-ACC)', kind: 'rev', col: 'rev_anacc' },
  { id: 'REV_BDF', name: 'Basic daily fee', kind: 'rev', col: 'rev_bdf' },
  { id: 'REV_DAP', name: 'Accommodation (DAP)', kind: 'rev', col: 'rev_dap' },
  { id: 'REV_ADDL', name: 'Additional services', kind: 'rev', col: 'rev_addl' },
  { id: 'REV_OTHER', name: 'Accommodation supplement', kind: 'rev', col: 'rev_other' },
  { id: 'REVENUE', name: 'Total revenue', kind: 'sub', col: 'revenue' },
  { id: 'EXP_CARE_WAGES', name: 'Care wages', kind: 'exp', col: 'exp_care_wages' },
  { id: 'EXP_AGENCY', name: 'Agency premium', kind: 'exp', col: 'exp_agency' },
  { id: 'EXP_CATERING', name: 'Catering & consumables', kind: 'exp', col: 'exp_catering' },
  { id: 'EXP_PROPERTY', name: 'Property & utilities', kind: 'exp', col: 'exp_property' },
  { id: 'EXP_ADMIN', name: 'Admin & corporate', kind: 'exp', col: 'exp_admin' },
  { id: 'EBITDA', name: 'EBITDA', kind: 'sub', col: 'ebitda' },
  { id: 'DEP', name: 'Depreciation', kind: 'below', col: 'dep' },
  { id: 'INT', name: 'Interest', kind: 'below', col: 'intr' },
  { id: 'NPBT', name: 'Net profit before tax', kind: 'sub', col: 'npbt' },
];
export const lineName = (id: string) => PL_LINES.find((l) => l.id === id)?.name ?? id;

export type Mode = 'MONTH' | 'YTD' | 'FY';

export function asOfMonth(boot: Bootstrap): string {
  return boot.months.filter((m) => m.isActual).map((m) => m.month).sort().at(-1)!;
}
/** Months covered by a period ending at `asOf` in the given mode (FY = the whole financial year of asOf). */
export function periodMonths(boot: Bootstrap, asOf: string, mode: Mode): string[] {
  const m = boot.months.find((x) => x.month === asOf)!;
  if (mode === 'MONTH') return [asOf];
  const fy = boot.months.filter((x) => x.fyYear === m.fyYear).map((x) => x.month).sort();
  return mode === 'YTD' ? fy.filter((x) => x <= asOf) : fy;
}
export function shiftYear(month: string, years: number): string {
  const [y, mo] = month.split('-');
  return `${Number(y) + years}-${mo}-01`;
}

export type Totals = Record<string, number>; // keyed by PL line id plus obd, abd, residents, care_hours, cash, rad

export function sumRows(rows: CalcRow[], months: string[], homes: string[] | null): Totals {
  const ms = new Set(months);
  const t: Totals = {};
  for (const l of PL_LINES) t[l.id] = 0;
  t.obd = 0; t.abd = 0; t.care_hours = 0;
  for (const r of rows) {
    if (!ms.has(r.month) || (homes && !homes.includes(r.residence_id))) continue;
    for (const l of PL_LINES) t[l.id] += Number(r[l.col!]);
    t.obd += r.obd; t.abd += r.beds * r.days; t.care_hours += r.care_hours;
  }
  // balances at the last month of the period
  const last = months.slice().sort().at(-1);
  t.cash = 0; t.rad = 0; t.rec = 0; t.ppe = 0; t.pay = 0; t.loan = 0; t.equity = 0;
  for (const r of rows) {
    if (r.month !== last || (homes && !homes.includes(r.residence_id))) continue;
    t.cash += r.cash; t.rad += r.rad; t.rec += r.rec; t.ppe += r.ppe; t.pay += r.pay; t.loan += r.loan; t.equity += r.equity;
  }
  return t;
}

export function budgetTotals(boot: Bootstrap, months: string[], homes: string[] | null): Totals {
  const ms = new Set(months);
  const t: Totals = {};
  for (const l of PL_LINES) t[l.id] = 0;
  for (const b of boot.budgetGl) {
    if (!ms.has(b.month) || (homes && !homes.includes(b.residence_id))) continue;
    if (b.account_id in t) t[b.account_id] += Number(b.amount);
  }
  t.REVENUE = ['REV_ANACC', 'REV_BDF', 'REV_DAP', 'REV_ADDL', 'REV_OTHER'].reduce((a, k) => a + t[k], 0);
  const exp = ['EXP_CARE_WAGES', 'EXP_AGENCY', 'EXP_CATERING', 'EXP_PROPERTY', 'EXP_ADMIN'].reduce((a, k) => a + t[k], 0);
  t.EBITDA = t.REVENUE - exp;
  t.NPBT = t.EBITDA - t.DEP - t.INT;
  // budget occupancy from budget drivers (bed-weighted)
  let occW = 0, beds = 0;
  for (const d of boot.budgetDrivers) {
    if (d.driver_id !== 'occupancy_pct' || !ms.has(d.month) || (homes && !homes.includes(d.residence_id))) continue;
    const b = boot.residences.find((r) => r.id === d.residence_id)?.beds ?? 0;
    occW += Number(d.value) * b; beds += b;
  }
  t.occupancy = beds ? occW / beds : NaN;
  return t;
}

export interface Kpis { revenue: number; ebitda: number; margin: number; occupancy: number; labourPct: number; cash: number }
export function kpis(t: Totals): Kpis {
  return {
    revenue: t.REVENUE, ebitda: t.EBITDA, margin: t.REVENUE ? (t.EBITDA / t.REVENUE) * 100 : 0,
    occupancy: t.abd ? (t.obd / t.abd) * 100 : (t.occupancy ?? 0),
    labourPct: t.REVENUE ? ((t.EXP_CARE_WAGES + t.EXP_AGENCY) / t.REVENUE) * 100 : 0, cash: t.cash,
  };
}

/** Signed EBITDA impact of a line variance (actual - budget), positive = good for EBITDA. */
export function ebitdaImpact(lineId: string, actual: number, budget: number): number {
  const isExp = lineId.startsWith('EXP');
  return isExp ? budget - actual : actual - budget;
}

export interface BridgeStep { home: string; homeName: string; line: string; lineName: string; impact: number }
/** EBITDA budget -> actual bridge by home x line, largest movers first, remainder collapsed. */
export function ebitdaBridge(boot: Bootstrap, run: ScenarioRun, months: string[], homes: string[] | null, top = 5) {
  const steps: BridgeStep[] = [];
  const hs = homes ?? boot.residences.map((r) => r.id);
  for (const h of hs) {
    const a = sumRows(run.all, months, [h]);
    const b = budgetTotals(boot, months, [h]);
    for (const l of PL_LINES.filter((x) => x.kind === 'rev' || x.kind === 'exp')) {
      const imp = ebitdaImpact(l.id, a[l.id], b[l.id]);
      steps.push({ home: h, homeName: boot.residences.find((r) => r.id === h)!.name, line: l.id, lineName: l.name, impact: imp });
    }
  }
  steps.sort((x, y) => Math.abs(y.impact) - Math.abs(x.impact));
  const head = steps.slice(0, top);
  const rest = steps.slice(top).reduce((s, x) => s + x.impact, 0);
  const a = sumRows(run.all, months, homes), b = budgetTotals(boot, months, homes);
  return { budget: b.EBITDA, actual: a.EBITDA, steps: head, other: rest };
}

// ------------------------------------------------------------------------------------------
// Cell explanations: plain-English formula for a P&L line in a given month x home
// ------------------------------------------------------------------------------------------
export interface Factor { label: string; value: number; unit: string; driver?: keyof Drivers }
export function explainLine(lineId: string, d: Drivers, ctx: { beds: number; days: number }): Factor[] {
  const occ: Factor = { label: 'Occupancy', value: d.occupancy_pct, unit: '%', driver: 'occupancy_pct' };
  const beds: Factor = { label: 'Beds', value: ctx.beds, unit: 'beds' };
  const days: Factor = { label: 'Days', value: ctx.days, unit: 'days' };
  switch (lineId) {
    case 'REV_ANACC': return [beds, occ, days, { label: 'AN-ACC rate', value: d.anacc_rate_pd, unit: 'A$/day', driver: 'anacc_rate_pd' }];
    case 'REV_BDF': return [beds, occ, days, { label: 'Basic daily fee', value: d.bdf_rate_pd, unit: 'A$/day', driver: 'bdf_rate_pd' }];
    case 'REV_DAP': return [beds, occ, days, { label: 'Residents paying DAP', value: d.dap_share_pct, unit: '%', driver: 'dap_share_pct' }, { label: 'Average DAP', value: d.dap_rate_pd, unit: 'A$/day', driver: 'dap_rate_pd' }];
    case 'REV_ADDL': return [beds, occ, days, { label: 'Additional services', value: d.addl_services_pd, unit: 'A$/day', driver: 'addl_services_pd' }];
    case 'EXP_CARE_WAGES': return [beds, occ, days, { label: 'Care minutes', value: d.care_minutes_prd, unit: 'min/day', driver: 'care_minutes_prd' }, { label: 'Wage rate', value: d.wage_rate_ph, unit: 'A$/h', driver: 'wage_rate_ph' }, { label: 'On-costs', value: d.oncost_pct, unit: '%', driver: 'oncost_pct' }];
    case 'EXP_AGENCY': return [{ label: 'Care hours', value: (ctx.beds * d.occupancy_pct / 100 * ctx.days * d.care_minutes_prd) / 60, unit: 'h' }, { label: 'Agency share', value: d.agency_share_pct, unit: '%', driver: 'agency_share_pct' }, { label: 'Agency premium', value: d.agency_premium_pct, unit: '%', driver: 'agency_premium_pct' }, { label: 'Employed cost', value: d.wage_rate_ph * (1 + d.oncost_pct / 100), unit: 'A$/h' }];
    case 'EXP_CATERING': return [beds, occ, days, { label: 'Catering per bed day', value: d.catering_pd, unit: 'A$/day', driver: 'catering_pd' }];
    case 'EXP_PROPERTY': return [{ label: 'Property & utilities', value: d.property_fixed_pm, unit: 'A$/month', driver: 'property_fixed_pm' }];
    case 'EXP_ADMIN': return [{ label: 'Group admin', value: d.admin_fixed_pm, unit: 'A$/month', driver: 'admin_fixed_pm' }];
    default: return [];
  }
}

/** The six drivers shown by default on the Plan screen. */
export const KEY_DRIVERS: (keyof Drivers)[] = ['occupancy_pct', 'anacc_rate_pd', 'care_minutes_prd', 'agency_share_pct', 'wage_rate_ph', 'hired_fte'];
