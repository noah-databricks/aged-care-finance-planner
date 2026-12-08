// Driver-by-driver variance of a P&L line against budget, by sequential substitution on the engine.
// Start from the budget's drivers, swap in this version's drivers one at a time (volume first, then rates),
// and record how much each swap moves the line. The steps add up exactly to model(version) - model(budget);
// whatever is left between that and the reported numbers (closed actuals vs the model, budget rounding,
// line adjustments) is reported separately as "other", never spread across drivers.
import { plLines, type Bootstrap, type DriverId, type Drivers, type PlAccount, type ScenarioRun } from './model';

const ORDER: DriverId[] = [
  'occupancy_pct', 'care_minutes_prd', 'agency_share_pct', 'agency_premium_pct', 'wage_rate_ph', 'oncost_pct',
  'anacc_rate_pd', 'bdf_rate_pd', 'dap_share_pct', 'dap_rate_pd', 'addl_services_pd', 'rad_share_pct',
  'catering_pd', 'property_fixed_pm', 'admin_fixed_pm',
];
export const DRIVER_LABEL: Record<string, string> = {
  occupancy_pct: 'Occupancy', care_minutes_prd: 'Care minutes planned', agency_share_pct: 'Agency share of care hours',
  agency_premium_pct: 'Agency premium rate', wage_rate_ph: 'Care wage rate', oncost_pct: 'Wage on-costs',
  anacc_rate_pd: 'AN-ACC funding rate', bdf_rate_pd: 'Basic daily fee', dap_share_pct: 'Residents paying a DAP',
  dap_rate_pd: 'Average DAP', addl_services_pd: 'Additional services rate', rad_share_pct: 'Residents paying a RAD',
  catering_pd: 'Catering per bed day', property_fixed_pm: 'Property & utilities', admin_fixed_pm: 'Group admin',
};
export const LINE_ACCOUNTS: PlAccount[] = ['REV_ANACC', 'REV_BDF', 'REV_DAP', 'REV_ADDL', 'REV_OTHER', 'EXP_CARE_WAGES', 'EXP_AGENCY', 'EXP_CATERING', 'EXP_PROPERTY', 'EXP_ADMIN'];
const COLS: Record<string, string> = {
  REV_ANACC: 'rev_anacc', REV_BDF: 'rev_bdf', REV_DAP: 'rev_dap', REV_ADDL: 'rev_addl', REV_OTHER: 'rev_other',
  EXP_CARE_WAGES: 'exp_care_wages', EXP_AGENCY: 'exp_agency', EXP_CATERING: 'exp_catering', EXP_PROPERTY: 'exp_property', EXP_ADMIN: 'exp_admin',
};

export interface VarianceStep { driver: string; label: string; budgetAvg: number; versionAvg: number; impact: number }
export interface LineVariance { account: string; reported: number; budget: number; steps: VarianceStep[]; other: number }

/** Variance of one P&L account (or several, summed with EBITDA sign when `ebitdaSign`) for one home over `months`. */
export function lineVariance(boot: Bootstrap, run: ScenarioRun, home: string, accounts: PlAccount[], months: string[], ebitdaSign = false): LineVariance {
  const sign = (a: string) => (ebitdaSign && a.startsWith('EXP') ? -1 : 1);
  const impact = new Map<string, number>(); const sums = new Map<string, { b: number; v: number; n: number }>();
  let modelB = 0, modelV = 0;
  for (const m of months) {
    const isAct = boot.months.find((x) => x.month === m)?.isActual;
    const cur0 = (isAct ? boot.actualDrivers.find((x) => x.month === m && x.residence_id === home) : run.resolved.get(`${m}|${home}`)?.drivers) as Drivers | undefined;
    const mo = boot.months.find((x) => x.month === m)!;
    const beds = boot.residences.find((r) => r.id === home)?.beds ?? 0;
    const totalBeds = boot.residences.reduce((a, r) => a + r.beds, 0);
    if (!cur0) continue;
    // closed-actual rows carry only the home drivers: take group drivers from the version's first forecast month
    const fill = run.resolved.get(`${boot.months.find((x) => !x.isActual)!.month}|${home}`)?.drivers;
    const cur = { ...cur0 } as Drivers;
    for (const k of ORDER) if (!Number.isFinite(Number(cur[k]))) (cur as Record<string, number>)[k] = Number(fill?.[k] ?? 0);
    const ctx = { beds, days: mo.days, fy_year: mo.fyYear, bed_share: beds / totalBeds };
    const bud: Drivers = { ...cur };
    for (const b of boot.budgetDrivers) if (b.month === m && (b.residence_id === home || b.residence_id === 'ALL') && b.driver_id in bud) (bud as Record<string, number>)[b.driver_id] = Number(b.value);
    const val = (d: Drivers) => accounts.reduce((a, acc) => a + sign(acc) * (plLines(d, ctx, 0, 0) as unknown as Record<string, number>)[acc], 0);
    const d: Drivers = { ...bud };
    let prev = val(d); modelB += prev;
    for (const k of ORDER) {
      const s = sums.get(k) ?? { b: 0, v: 0, n: 0 }; s.b += Number(bud[k]); s.v += Number(cur[k]); s.n += 1; sums.set(k, s);
      if (d[k] === cur[k]) continue;
      d[k] = cur[k];
      const v = val(d); impact.set(k, (impact.get(k) ?? 0) + v - prev); prev = v;
    }
    modelV += prev;
  }
  const ms = new Set(months);
  const reported = run.all.filter((r) => r.residence_id === home && ms.has(r.month)).reduce((a, r) => a + accounts.reduce((x, acc) => x + sign(acc) * Number((r as unknown as Record<string, number>)[COLS[acc]]), 0), 0);
  const budget = boot.budgetGl.filter((b) => b.residence_id === home && ms.has(b.month) && accounts.includes(b.account_id as PlAccount)).reduce((a, b) => a + sign(b.account_id) * Number(b.amount), 0);
  const steps = [...impact.entries()].filter(([, v]) => Math.abs(v) >= 500).map(([k, v]) => {
    const s = sums.get(k)!; return { driver: k, label: DRIVER_LABEL[k] ?? k, budgetAvg: s.b / s.n, versionAvg: s.v / s.n, impact: v };
  }).sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact));
  const explained = steps.reduce((a, s) => a + s.impact, 0);
  void modelB; void modelV;
  return { account: accounts.join('+'), reported, budget, steps, other: reported - budget - explained };
}
