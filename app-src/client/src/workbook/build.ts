// Builds the FY27 Forecast workbook from the governed data: real formulas over named lines.
// Layout per home tab: drivers (blue inputs) -> workings -> P&L -> balance & cash -> care-minute checks.
// Columns: A label, B unit, C..F Jul-Oct 26 actuals (locked), G..N Nov 26-Jun 27 forecast, O FY27, P Budget, Q Var.
import type { Bootstrap, CalcRow, PlanState } from '../../../shared/engine/model';
import { runScenario } from '../../../shared/engine/model';

export const ACT = ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01'];
export const FC = ['2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01', '2027-04-01', '2027-05-01', '2027-06-01'];
export const MONTHS = [...ACT, ...FC];
export const COL = { label: 0, unit: 1, firstAct: 2, firstFc: 6, lastFc: 13, fy: 14, budget: 15, var: 16 } as const;
export const colLetter = (c: number) => String.fromCharCode(65 + c);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const monLabel = (m: string) => `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;
export const excelSerial = (m: string) => Math.round((Date.parse(`${m}T00:00:00Z`) - Date.parse('1899-12-30T00:00:00Z')) / 864e5);

export type RowKind = 'title' | 'subtitle' | 'header' | 'status' | 'section' | 'input' | 'scalar' | 'formula' | 'recursive' | 'total' | 'check' | 'blank' | 'value';
export interface RowSpec {
  key: string; label: string; unit?: string; kind: RowKind; name?: string;
  driver?: string;            // engine driver id (inputs)
  account?: string;           // engine P&L account (for budget / mapping)
  formula?: string;           // spill formula anchored at G (named)
  cellFormula?: (col: string, prev: string, r: (k: string) => number) => string; // per-cell formula
  actual?: (m: string) => number | string | null;  // value for actual columns
  fy?: 'sum' | 'avg' | 'last' | 'none';
  budget?: number | null; favourable?: 'up' | 'down';
  scalar?: number; fmt?: 'money' | 'pct' | 'num1' | 'num0' | 'num2' | 'rate';
}

export interface NameDef { id: string; name: string; ref: string; sheetId: string | null }
export interface CellMeta { sheet: string; home: string | null; row: RowSpec; month: string | null }
export interface WorkbookModel { data: Record<string, unknown>; names: NameDef[]; meta: Map<string, CellMeta>; rowsBySheet: Map<string, RowSpec[]>; homes: string[] }

const FONT = 'Inter, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
const STYLE = {
  title: { ff: FONT, fs: 14, bl: 1, cl: { rgb: '#1f2937' } },
  subtitle: { ff: FONT, fs: 10, cl: { rgb: '#6b7280' } },
  header: { ff: FONT, fs: 10, bl: 1, cl: { rgb: '#374151' }, bg: { rgb: '#f1f3f6' }, ht: 3 },
  headerFc: { ff: FONT, fs: 10, bl: 1, cl: { rgb: '#374151' }, bg: { rgb: '#eef2f7' }, ht: 3 },
  status: { ff: FONT, fs: 9, cl: { rgb: '#6b7280' }, ht: 3 },
  section: { ff: FONT, fs: 10, bl: 1, cl: { rgb: '#334155' }, bg: { rgb: '#f8fafc' } },
  label: { ff: FONT, fs: 11, cl: { rgb: '#1f2937' } },
  labelBold: { ff: FONT, fs: 11, bl: 1, cl: { rgb: '#1f2937' } },
  unit: { ff: FONT, fs: 9, cl: { rgb: '#6b7280' } },
} as const;
const FMT = { money: '#,##0', pct: '0.0', num1: '#,##0.0', num0: '#,##0', num2: '#,##0.00', rate: '#,##0.00' } as const;
const numStyle = (kind: 'input' | 'actual' | 'formula' | 'total' | 'budget', fmt: keyof typeof FMT) => {
  const base = { ff: FONT, fs: 11, ht: 3, n: { pattern: FMT[fmt] } } as Record<string, unknown>;
  if (kind === 'input') return { ...base, cl: { rgb: '#1d4ed8' } };                       // blue = input
  if (kind === 'actual') return { ...base, cl: { rgb: '#57534e' }, bg: { rgb: '#f3f2ef' } }; // grey = closed actual
  if (kind === 'total') return { ...base, bl: 1, cl: { rgb: '#1c1917' }, bd: { t: { s: 1, cl: { rgb: '#d6d3cc' } } } };
  if (kind === 'budget') return { ...base, cl: { rgb: '#78716c' }, bg: { rgb: '#faf9f7' } };
  return { ...base, cl: { rgb: '#1c1917' } };                                              // black = formula
};

export function buildWorkbook(boot: Bootstrap, state: PlanState, scenarioId: string): WorkbookModel {
  const run = runScenario(boot, state, scenarioId);
  const names: NameDef[] = [];
  const meta = new Map<string, CellMeta>();
  const rowsBySheet = new Map<string, RowSpec[]>();
  const styleMap: Record<string, unknown> = {};
  const sty = (s: unknown) => { const k = JSON.stringify(s); for (const [id, v] of Object.entries(styleMap)) if (JSON.stringify(v) === k) return id; const id = `st${Object.keys(styleMap).length}`; styleMap[id] = s; return id; };

  const totalBeds = boot.residences.reduce((a, r) => a + r.beds, 0);
  const act = (m: string, h: string) => boot.actual.find((x) => x.month === m && x.residence_id === h) as CalcRow;
  const actDrv = (m: string, h: string) => boot.actualDrivers.find((x) => x.month === m && x.residence_id === h) as unknown as Record<string, number>;
  const fcDrv = (m: string, h: string) => run.resolved.get(`${m}|${h}`)!.drivers as unknown as Record<string, number>;
  const plan = (m: string, h: string) => boot.planBase.find((x) => x.month === m && x.residence_id === h) as unknown as Record<string, number>;
  const budget = (h: string, acct: string) => boot.budgetGl.filter((b) => b.residence_id === h && b.account_id === acct && b.month >= '2026-07-01' && b.month <= '2027-06-01').reduce((a, b) => a + b.amount, 0);
  const gh = (h: string) => boot.guardrailHomes.find((g) => g.residence_id === h)!;
  const gp = boot.guardrailParams;

  const sheets: Record<string, unknown> = {};
  const order: string[] = [];

  // ------------------------------------------------------------------ Assumptions
  const asRows: RowSpec[] = [
    { key: 'title', label: 'Group assumptions · FY27', kind: 'title' },
    { key: 'sub', label: 'Shared by every home. Blue cells are inputs.', kind: 'subtitle' },
    { key: 'hdr', label: '', kind: 'header' },
    { key: 'status', label: '', kind: 'status' },
    { key: 's1', label: 'Group drivers (by month)', kind: 'section' },
    { key: 'admin', label: 'Group admin & corporate', unit: 'A$/month', kind: 'input', name: 'Group_admin', driver: 'admin_fixed_pm', fmt: 'money', fy: 'sum' },
    { key: 'repay', label: 'Group loan repayments', unit: 'A$/month', kind: 'input', name: 'Group_repay', driver: 'loan_repay_pm', fmt: 'money', fy: 'sum' },
    { key: 'rate', label: 'Interest rate', unit: '% p.a.', kind: 'input', name: 'Interest_rate', driver: 'interest_rate_pct', fmt: 'num2', fy: 'avg' },
    { key: 'b1', label: '', kind: 'blank' },
    { key: 's2', label: 'Settings', kind: 'section' },
    { key: 'beds', label: 'Total beds', unit: 'beds', kind: 'scalar', name: 'Total_beds', scalar: totalBeds, fmt: 'num0' },
    { key: 'ppe', label: 'Opening PP&E per bed', unit: 'A$', kind: 'scalar', name: 'PPE_per_bed', scalar: 650000, fmt: 'money' },
    { key: 'bshare', label: 'Depreciable buildings share', unit: 'ratio', kind: 'scalar', name: 'Building_share', scalar: 0.4, fmt: 'num2' },
    { key: 'supp', label: 'Accommodation supplement (FY27)', unit: 'A$/day', kind: 'scalar', name: 'Supplement_rate', scalar: 60.5 * Math.pow(1.025, 3), fmt: 'num2' },
    { key: 'fteh', label: 'Hours per employed FTE', unit: 'h/month', kind: 'scalar', name: 'FTE_hours', scalar: gp.fte_hours_pm, fmt: 'num0' },
    { key: 'floor', label: 'Liquidity floor (board policy)', unit: '% of RADs', kind: 'scalar', name: 'Floor_pct', scalar: gp.liquidity_floor_pct_rad, fmt: 'num1' },
  ];
  const grpDrv = (m: string, d: string) => (ACT.includes(m) ? actDrv(m, boot.residences[0].id)[d] : fcDrv(m, boot.residences[0].id)[d]);
  for (const r of asRows) if (r.driver) r.actual = (m) => grpDrv(m, r.driver!);
  addSheet('assumptions', 'Assumptions', asRows, null);

  // ------------------------------------------------------------------ Home tabs
  for (const res of boot.residences) {
    const h = res.id, g = gh(h);
    const st = boot.state.find((s) => s.residence_id === h)!;
    const ad = (d: string) => (m: string) => actDrv(m, h)?.[d] ?? null;
    const aRow = (c: keyof CalcRow) => (m: string) => Number(act(m, h)[c]);
    const R: RowSpec[] = [
      { key: 'title', label: `${res.name} · FY27 forecast`, kind: 'title' },
      { key: 'sub', label: `${res.beds} beds · version: November reforecast · blue = input, black = formula, grey = closed actuals`, kind: 'subtitle' },
      { key: 'hdr', label: 'A$ unless stated', kind: 'header' },
      { key: 'status', label: '', kind: 'status' },
      { key: 'days', label: 'Days in month', unit: 'days', kind: 'value', name: 'DaysInMonth', actual: (m) => boot.months.find((x) => x.month === m)!.days, fmt: 'num0', fy: 'sum' },
      { key: 's_set', label: 'Home settings', kind: 'section' },
      { key: 'beds', label: 'Beds', unit: 'beds', kind: 'scalar', name: 'Beds', scalar: res.beds, fmt: 'num0' },
      { key: 'bedshare', label: 'Share of group beds', unit: 'ratio', kind: 'formula', name: 'Bed_share', fmt: 'num2' },
      { key: 'rnshare', label: 'RN share of care minutes', unit: '%', kind: 'scalar', name: 'RN_share', scalar: g.rn_share_pct, fmt: 'num1' },
      { key: 'ctarget', label: 'Care-minute target', unit: 'min/day', kind: 'scalar', name: 'Care_target', scalar: g.care_min_target, fmt: 'num1' },
      { key: 'rntarget', label: 'RN-minute target', unit: 'min/day', kind: 'scalar', name: 'RN_target', scalar: g.rn_min_target, fmt: 'num1' },
      { key: 's_drv', label: 'Drivers', kind: 'section' },
      { key: 'occ', label: 'Occupancy', unit: '%', kind: 'input', name: 'Occupancy', driver: 'occupancy_pct', fmt: 'pct', fy: 'avg' },
      { key: 'anacc', label: 'AN-ACC funding', unit: 'A$/bed day', kind: 'input', name: 'ANACC_rate', driver: 'anacc_rate_pd', fmt: 'rate', fy: 'avg' },
      { key: 'bdf', label: 'Basic daily fee', unit: 'A$/bed day', kind: 'input', name: 'Daily_fee_rate', driver: 'bdf_rate_pd', fmt: 'rate', fy: 'avg' },
      { key: 'dapsh', label: 'Residents paying a DAP', unit: '%', kind: 'input', name: 'DAP_share', driver: 'dap_share_pct', fmt: 'pct', fy: 'avg' },
      { key: 'daprate', label: 'Average DAP', unit: 'A$/day', kind: 'input', name: 'DAP_rate', driver: 'dap_rate_pd', fmt: 'rate', fy: 'avg' },
      { key: 'addl', label: 'Additional services', unit: 'A$/bed day', kind: 'input', name: 'Addl_per_day', driver: 'addl_services_pd', fmt: 'rate', fy: 'avg' },
      { key: 'cmin', label: 'Care minutes planned', unit: 'min/day', kind: 'input', name: 'Care_minutes', driver: 'care_minutes_prd', fmt: 'num0', fy: 'avg' },
      { key: 'wage', label: 'Care wage rate', unit: 'A$/h', kind: 'input', name: 'Wage_rate', driver: 'wage_rate_ph', fmt: 'rate', fy: 'avg' },
      { key: 'oncost', label: 'Wage on-costs', unit: '%', kind: 'input', name: 'Oncost', driver: 'oncost_pct', fmt: 'pct', fy: 'avg' },
      { key: 'agency', label: 'Agency share of care hours', unit: '%', kind: 'input', name: 'Agency_share', driver: 'agency_share_pct', fmt: 'pct', fy: 'avg' },
      { key: 'aprem', label: 'Agency premium', unit: '%', kind: 'input', name: 'Agency_premium', driver: 'agency_premium_pct', fmt: 'pct', fy: 'avg' },
      { key: 'cater', label: 'Catering & consumables', unit: 'A$/bed day', kind: 'input', name: 'Catering_per_day', driver: 'catering_pd', fmt: 'rate', fy: 'avg' },
      { key: 'prop', label: 'Property & utilities', unit: 'A$/month', kind: 'input', name: 'Property_fixed', driver: 'property_fixed_pm', fmt: 'money', fy: 'sum' },
      { key: 'radsh', label: 'Residents paying a RAD', unit: '%', kind: 'input', name: 'RAD_share', driver: 'rad_share_pct', fmt: 'pct', fy: 'avg' },
      { key: 'avgrad', label: 'Average RAD (new admissions)', unit: 'A$', kind: 'input', name: 'Avg_RAD', driver: 'avg_rad', fmt: 'money', fy: 'avg' },
      { key: 'turn', label: 'Resident turnover', unit: '%/month', kind: 'input', name: 'Turnover', driver: 'resident_turnover_pct_pm', fmt: 'pct', fy: 'avg' },
      { key: 'debt', label: 'Debtor days', unit: 'days', kind: 'input', name: 'Debtor_days', driver: 'debtor_days', fmt: 'num0', fy: 'avg' },
      { key: 'cred', label: 'Creditor days', unit: 'days', kind: 'input', name: 'Creditor_days', driver: 'creditor_days', fmt: 'num0', fy: 'avg' },
      { key: 'capex', label: 'Capex', unit: 'A$/month', kind: 'input', name: 'Capex', driver: 'capex_pm', fmt: 'money', fy: 'sum' },
      { key: 'fte', label: 'Extra employed staff', unit: 'FTE', kind: 'input', name: 'Extra_FTE', driver: 'hired_fte', fmt: 'num1', fy: 'avg' },
      { key: 's_work', label: 'Workings', kind: 'section' },
      { key: 'obd', label: 'Occupied bed days', unit: 'days', kind: 'formula', name: 'Bed_days', formula: '=Beds*Occupancy/100*DaysInMonth', actual: aRow('obd'), fmt: 'num0', fy: 'sum' },
      { key: 'chours', label: 'Care hours', unit: 'h', kind: 'formula', name: 'Care_hours', formula: '=Bed_days*Care_minutes/60', actual: aRow('care_hours'), fmt: 'num0', fy: 'sum' },
      { key: 'ecost', label: 'Employed cost per hour', unit: 'A$/h', kind: 'formula', name: 'Employed_cost', formula: '=Wage_rate*(1+Oncost/100)', actual: (m) => ad('wage_rate_ph')(m)! * (1 + ad('oncost_pct')(m)! / 100), fmt: 'rate', fy: 'avg' },
      { key: 's_pl', label: 'Profit & loss', kind: 'section' },
      { key: 'r_anacc', label: 'Care funding (AN-ACC)', kind: 'formula', name: 'Care_funding', formula: '=Bed_days*ANACC_rate', actual: aRow('rev_anacc'), account: 'REV_ANACC', fy: 'sum', fmt: 'money', favourable: 'up' },
      { key: 'r_bdf', label: 'Basic daily fee', kind: 'formula', name: 'Daily_fees', formula: '=Bed_days*Daily_fee_rate', actual: aRow('rev_bdf'), account: 'REV_BDF', fy: 'sum', fmt: 'money', favourable: 'up' },
      { key: 'r_dap', label: 'Accommodation (DAP)', kind: 'formula', name: 'DAP_income', formula: '=Bed_days*DAP_share/100*DAP_rate', actual: aRow('rev_dap'), account: 'REV_DAP', fy: 'sum', fmt: 'money', favourable: 'up' },
      { key: 'r_addl', label: 'Additional services', kind: 'formula', name: 'Addl_services', formula: '=Bed_days*Addl_per_day', actual: aRow('rev_addl'), account: 'REV_ADDL', fy: 'sum', fmt: 'money', favourable: 'up' },
      { key: 'r_supp', label: 'Accommodation supplement', kind: 'formula', name: 'Supplement', formula: '=Bed_days*(100-RAD_share-DAP_share)/100*Supplement_rate', actual: aRow('rev_other'), account: 'REV_OTHER', fy: 'sum', fmt: 'money', favourable: 'up' },
      { key: 'rev', label: 'Total revenue', kind: 'total', name: 'Total_revenue', actual: aRow('revenue'), fy: 'sum', fmt: 'money', favourable: 'up' },
      { key: 'e_wage', label: 'Care wages', kind: 'formula', name: 'Care_wages', formula: '=Care_hours*Employed_cost', actual: aRow('exp_care_wages'), account: 'EXP_CARE_WAGES', fy: 'sum', fmt: 'money', favourable: 'down' },
      { key: 'e_agency', label: 'Agency premium', kind: 'formula', name: 'Agency_cost', formula: '=Care_hours*Agency_share/100*Employed_cost*Agency_premium/100', actual: aRow('exp_agency'), account: 'EXP_AGENCY', fy: 'sum', fmt: 'money', favourable: 'down' },
      { key: 'e_cater', label: 'Catering & consumables', kind: 'formula', name: 'Catering', formula: '=Bed_days*Catering_per_day', actual: aRow('exp_catering'), account: 'EXP_CATERING', fy: 'sum', fmt: 'money', favourable: 'down' },
      { key: 'e_prop', label: 'Property & utilities', kind: 'formula', name: 'Property', formula: '=Property_fixed', actual: aRow('exp_property'), account: 'EXP_PROPERTY', fy: 'sum', fmt: 'money', favourable: 'down' },
      { key: 'e_admin', label: 'Admin & corporate', kind: 'formula', name: 'Admin', formula: '=Group_admin*Bed_share', actual: aRow('exp_admin'), account: 'EXP_ADMIN', fy: 'sum', fmt: 'money', favourable: 'down' },
      { key: 'cost', label: 'Total costs', kind: 'total', name: 'Total_costs', actual: (m) => { const a = act(m, h); return a.exp_care_wages + a.exp_agency + a.exp_catering + a.exp_property + a.exp_admin; }, fy: 'sum', fmt: 'money', favourable: 'down' },
      { key: 'ebitda', label: 'EBITDA', kind: 'total', name: 'EBITDA', formula: '=Total_revenue-Total_costs', actual: aRow('ebitda'), fy: 'sum', fmt: 'money', favourable: 'up' },
      { key: 'dep', label: 'Depreciation', kind: 'formula', name: 'Depreciation', formula: '=Beds*PPE_per_bed*Building_share/360+Cum_capex/120', actual: aRow('dep'), account: 'DEP', fy: 'sum', fmt: 'money', favourable: 'down' },
      { key: 'int', label: 'Interest', kind: 'recursive', name: 'Interest', cellFormula: (c, p, r) => `=${p}${r('loan')}*Assumptions!${c}${R_AS('rate')}/100/12`, actual: aRow('intr'), account: 'INT', fy: 'sum', fmt: 'money', favourable: 'down' },
      { key: 'npbt', label: 'Net profit before tax', kind: 'total', name: 'NPBT', formula: '=EBITDA-Depreciation-Interest', actual: aRow('npbt'), fy: 'sum', fmt: 'money', favourable: 'up' },
      { key: 's_bs', label: 'Balance sheet & cash', kind: 'section' },
      { key: 'resid', label: 'Residents', unit: 'avg', kind: 'formula', name: 'Residents', formula: '=Beds*Occupancy/100', actual: aRow('residents'), fmt: 'num1', fy: 'last' },
      { key: 'radin', label: 'RADs received', kind: 'recursive', name: 'RAD_in', cellFormula: (c, p, r) => `=MAX(0,${p}${r('resid')}*${c}${r('turn')}/100+${c}${r('resid')}-${p}${r('resid')})*${c}${r('radsh')}/100*${c}${r('avgrad')}`, actual: aRow('rad_in'), fmt: 'money', fy: 'sum' },
      { key: 'rad', label: 'RAD liability', kind: 'recursive', name: 'RAD_balance', cellFormula: (c, p, r) => `=${p}${r('rad')}*(1-${c}${r('turn')}/100)+${c}${r('radin')}`, actual: aRow('rad'), fmt: 'money', fy: 'last' },
      { key: 'rec', label: 'Receivables', kind: 'formula', name: 'Receivables', formula: '=Total_revenue/DaysInMonth*Debtor_days', actual: aRow('rec'), fmt: 'money', fy: 'last' },
      { key: 'pay', label: 'Payables', kind: 'formula', name: 'Payables', formula: '=(Agency_cost+Catering+Property+Admin)/DaysInMonth*Creditor_days', actual: aRow('pay'), fmt: 'money', fy: 'last' },
      { key: 'repay', label: 'Loan repayment', kind: 'formula', name: 'Repayment', formula: '=Group_repay*Bed_share', actual: (m) => -Number(act(m, h).cf_loan_repay), fmt: 'money', fy: 'sum' },
      { key: 'loan', label: 'Loan', kind: 'recursive', name: 'Loan', cellFormula: (c, p, r) => `=${p}${r('loan')}-${c}${r('repay')}`, actual: aRow('loan'), fmt: 'money', fy: 'last' },
      { key: 'cumcap', label: 'Capex to date (since Jul 23)', kind: 'recursive', name: 'Cum_capex', cellFormula: (c, p, r) => `=${p}${r('cumcap')}+${c}${r('capex')}`, actual: aRow('cum_capex'), fmt: 'money', fy: 'last' },
      { key: 'ppe', label: 'Property, plant & equipment', kind: 'recursive', cellFormula: (c, p, r) => `=${p}${r('ppe')}+${c}${r('capex')}-${c}${r('dep')}`, actual: aRow('ppe'), fmt: 'money', fy: 'last' },
      { key: 'equity', label: 'Equity', kind: 'recursive', cellFormula: (c, p, r) => `=${p}${r('equity')}+${c}${r('npbt')}`, actual: aRow('equity'), fmt: 'money', fy: 'last' },
      { key: 'cash', label: 'Cash', kind: 'recursive', name: 'Cash', cellFormula: (c, p, r) => `=${p}${r('cash')}+${c}${r('npbt')}+${c}${r('dep')}-(${c}${r('rec')}-${p}${r('rec')})+(${c}${r('pay')}-${p}${r('pay')})+(${c}${r('rad')}-${p}${r('rad')})-${c}${r('capex')}-${c}${r('repay')}`, actual: aRow('cash'), fmt: 'money', fy: 'last' },
      { key: 'bscheck', label: 'Check: assets − liabilities − equity', kind: 'check', cellFormula: (c, _p, r) => `=ROUND(${c}${r('cash')}+${c}${r('rec')}+${c}${r('ppe')}-${c}${r('rad')}-${c}${r('pay')}-${c}${r('loan')}-${c}${r('equity')},0)`, fmt: 'num0', fy: 'none' },
      { key: 's_care', label: 'Care minutes (guardrail)', kind: 'section' },
      { key: 'roster', label: 'Rostered employed hours', unit: 'h · roster', kind: 'value', name: 'Rostered_hours', actual: () => null, fmt: 'num0', fy: 'sum' },
      { key: 'capacity', label: 'Employed capacity incl. extra staff', unit: 'h', kind: 'formula', name: 'Capacity', formula: '=Rostered_hours+Extra_FTE*FTE_hours', fmt: 'num0', fy: 'sum' },
      { key: 'delivered', label: 'Care minutes delivered', unit: 'min/day', kind: 'formula', name: 'Delivered_minutes', formula: '=IF(Care_hours<Capacity/(1-Agency_share/100),Care_hours,Capacity/(1-Agency_share/100))*60/Bed_days', fmt: 'num1', fy: 'avg' },
      { key: 'rnmin', label: 'RN minutes delivered', unit: 'min/day', kind: 'formula', name: 'RN_minutes', formula: '=Delivered_minutes*RN_share/100', fmt: 'num1', fy: 'avg' },
      { key: 'carestatus', label: 'Status vs targets', kind: 'check', cellFormula: (c, _p, r) => `=IF(${c}${r('delivered')}<Care_target-0.0001,"Below target",IF(${c}${r('rnmin')}<RN_target-0.0001,"RN below","OK"))`, fy: 'none' },
    ];
    // inputs: actual columns show the actual driver values
    for (const row of R) if (row.kind === 'input' && row.driver) row.actual = row.driver === 'hired_fte' ? () => 0 : ad(row.driver);
    // actual months: care minutes delivered = planned (no shortfall recorded in actuals)
    R.find((x) => x.key === 'delivered')!.actual = ad('care_minutes_prd');
    R.find((x) => x.key === 'rnmin')!.actual = (m) => (ad('care_minutes_prd')(m) ?? 0) * g.rn_share_pct / 100;
    // rostered hours (operational data): base-plan employed hours x (1 + slack)
    const roster = R.find((x) => x.key === 'roster')!;
    roster.actual = (m) => { const p = plan(m, h); if (!p) return null; const obd = res.beds * p.occupancy_pct / 100 * p.days; return obd * p.care_minutes_prd / 60 * (1 - p.agency_share_pct / 100) * (1 + gp.capacity_slack_pct / 100); };
    for (const row of R) if (row.account) row.budget = budget(h, row.account);
    R.find((x) => x.key === 'rev')!.budget = ['REV_ANACC', 'REV_BDF', 'REV_DAP', 'REV_ADDL', 'REV_OTHER'].reduce((a, k) => a + budget(h, k), 0);
    R.find((x) => x.key === 'cost')!.budget = ['EXP_CARE_WAGES', 'EXP_AGENCY', 'EXP_CATERING', 'EXP_PROPERTY', 'EXP_ADMIN'].reduce((a, k) => a + budget(h, k), 0);
    R.find((x) => x.key === 'ebitda')!.budget = R.find((x) => x.key === 'rev')!.budget! - R.find((x) => x.key === 'cost')!.budget!;
    R.find((x) => x.key === 'npbt')!.budget = R.find((x) => x.key === 'ebitda')!.budget! - budget(h, 'DEP') - budget(h, 'INT');
    addSheet(h.toLowerCase(), res.name, R, h, { st, fc: (m, d) => fcDrv(m, h)[d] });
  }

  // ------------------------------------------------------------------ Consolidated
  const homeSheets = boot.residences.map((r) => r.name);
  const CON: RowSpec[] = [
    { key: 'title', label: 'Consolidated · FY27', kind: 'title' },
    { key: 'sub', label: 'Sums of the five home tabs (formulas). Add a line on any home and it flows here.', kind: 'subtitle' },
    { key: 'hdr', label: 'A$', kind: 'header' },
    { key: 'status', label: '', kind: 'status' },
    { key: 's_pl', label: 'Profit & loss', kind: 'section' },
    ...['r_anacc', 'r_bdf', 'r_dap', 'r_addl', 'r_supp', 'rev', 'e_wage', 'e_agency', 'e_cater', 'e_prop', 'e_admin', 'cost', 'ebitda', 'dep', 'int', 'npbt'].map((k) => {
      const src = rowsBySheet.get('crp')!.find((x) => x.key === k)!;
      return { key: k, label: src.label, kind: (src.kind === 'total' ? 'total' : 'formula') as RowKind, link: k, fy: 'sum' as const, fmt: 'money' as const, favourable: src.favourable, account: src.account } as RowSpec & { link: string };
    }),
    { key: 's_cash', label: 'Cash & liquidity', kind: 'section' },
    { key: 'cash', label: 'Group cash', kind: 'formula', fy: 'last', fmt: 'money' } as RowSpec,
    { key: 'rad', label: 'Group RAD liability', kind: 'formula', fy: 'last', fmt: 'money' } as RowSpec,
    { key: 'floor', label: 'Liquidity floor (board policy)', kind: 'formula', fy: 'last', fmt: 'money' } as RowSpec,
    { key: 'headroom', label: 'Headroom above the floor', kind: 'total', fy: 'last', fmt: 'money' } as RowSpec,
    { key: 'liqstatus', label: 'Status', kind: 'check', fy: 'none' } as RowSpec,
  ];
  addSheet('consolidated', 'Consolidated', CON, 'GROUP', undefined, homeSheets);

  addVersions();
  const data = {
    id: 'fy27-forecast', name: 'FY27 Forecast', appVersion: '1.0.0', locale: 'enUS',
    sheetOrder: order, sheets, styles: styleMap,
  };
  return { data, names, meta, rowsBySheet, homes: boot.residences.map((r) => r.id) };

  // ------------------------------------------------------------------ helpers
  function addVersions() {
    // Versions are columns. The live column is formulas into this workbook; the others come from the governed model.
    const con = rowsBySheet.get('consolidated')!;
    const cr = (k: string) => con.findIndex((x) => x.key === k) + 1;
    const fyCol = colLetter(COL.fy);
    const measures: { key: string; label: string; live: string; budget?: number | null }[] = [
      { key: 'rev', label: 'Revenue', live: `=Consolidated!${fyCol}${cr('rev')}` },
      { key: 'e_agency', label: 'Agency premium', live: `=Consolidated!${fyCol}${cr('e_agency')}` },
      { key: 'ebitda', label: 'EBITDA', live: `=Consolidated!${fyCol}${cr('ebitda')}` },
      { key: 'npbt', label: 'Net profit before tax', live: `=Consolidated!${fyCol}${cr('npbt')}` },
      { key: 'cash', label: 'Group cash, 30 Jun 2027', live: `=Consolidated!${colLetter(COL.lastFc)}${cr('cash')}` },
      { key: 'headroom', label: 'Lowest liquidity headroom', live: `=MIN(Consolidated!${colLetter(COL.firstFc)}${cr('headroom')}:${colLetter(COL.lastFc)}${cr('headroom')})` },
    ];
    const cellData: Record<number, Record<number, Record<string, unknown>>> = {};
    const put = (r: number, c: number, v: Record<string, unknown>) => { (cellData[r] ??= {})[c] = v; };
    put(0, 0, { v: 'Versions · FY27, group', s: sty(STYLE.title) });
    put(1, 0, { v: 'Every version of the plan side by side. The live column is formulas into this workbook; the others are stored versions from the governed model.', s: sty(STYLE.subtitle) });
    const heads = ['', 'Budget', 'October forecast', 'November reforecast (live)'];
    for (let j = 0; j < 10; j++) put(3, j, { v: heads[j] ?? '', s: sty(j === 3 ? STYLE.headerFc : STYLE.header) });
    for (let i = 0; i < 6; i++) for (let j = 1; j < 10; j++) if (j !== 3) put(4 + i, j, { s: sty(numStyle(j <= 2 ? 'budget' : 'formula', 'money')) });
    measures.forEach((m, i) => {
      put(4 + i, 0, { v: m.label, s: sty(m.key === 'ebitda' ? STYLE.labelBold : STYLE.label) });
      put(4 + i, 3, { f: m.live, s: sty(numStyle(m.key === 'ebitda' ? 'total' : 'formula', 'money')) });
    });
    rowsBySheet.set('versions', measures.map((m) => ({ key: m.key, label: m.label, kind: 'value' as RowKind })));
    order.push('versions');
    sheets['versions'] = { id: 'versions', name: 'Versions', rowCount: 20, columnCount: 10, cellData, defaultColumnWidth: 190, defaultRowHeight: 24, columnData: { 0: { w: 250 } }, freeze: { xSplit: 1, ySplit: 4, startRow: 4, startColumn: 1 }, showGridlines: 1 };
  }

  function R_AS(key: string) { return rowsBySheet.get('assumptions')!.findIndex((x) => x.key === key) + 1; }

  function addSheet(id: string, name: string, rows: RowSpec[], home: string | null, src?: { st: Record<string, number> | object; fc: (m: string, d: string) => number }, homeSheetNames?: string[]) {
    rowsBySheet.set(id, rows);
    order.push(id);
    const cellData: Record<number, Record<number, Record<string, unknown>>> = {};
    const put = (r: number, c: number, v: Record<string, unknown>) => { (cellData[r] ??= {})[c] = v; };
    const rowOf = (key: string) => rows.findIndex((x) => x.key === key) + 1; // 1-based
    const L = colLetter;
    const scopeId = home && home !== 'GROUP' ? id : null;
    rows.forEach((row, i) => {
      const r = i; const r1 = i + 1;
      if (row.kind === 'title') { put(r, 0, { v: row.label, s: sty(STYLE.title) }); return; }
      if (row.kind === 'subtitle') { put(r, 0, { v: row.label, s: sty(STYLE.subtitle) }); return; }
      if (row.kind === 'header') {
        put(r, 0, { v: row.label, s: sty({ ...STYLE.header, ht: 1 }) }); put(r, 1, { v: '', s: sty(STYLE.header) });
        MONTHS.forEach((m, j) => put(r, COL.firstAct + j, { v: excelSerial(m), s: sty({ ...(j < ACT.length ? STYLE.header : STYLE.headerFc), n: { pattern: 'mmm yy' } }) }));
        if (home && home !== 'GROUP') names.push({ id: `${id}_Month`, name: 'Month', ref: `'${name}'!$G$${r1}:$N$${r1}`, sheetId: id });
        put(r, COL.fy, { v: 'FY27', s: sty(STYLE.header) }); put(r, COL.budget, { v: 'Budget', s: sty(STYLE.header) }); put(r, COL.var, { v: 'Var', s: sty(STYLE.header) });
        return;
      }
      if (row.kind === 'status') {
        MONTHS.forEach((_m, j) => put(r, COL.firstAct + j, { v: j < ACT.length ? 'actual' : 'forecast', s: sty(STYLE.status) }));
        put(r, COL.var, { v: 'fav / (unfav)', s: sty(STYLE.status) });
        return;
      }
      if (row.kind === 'section') { for (let c = 0; c <= COL.var; c++) put(r, c, { v: c === 0 ? row.label.toUpperCase() : '', s: sty(STYLE.section) }); return; }
      if (row.kind === 'blank') return;
      put(r, 0, { v: row.label, s: sty(row.kind === 'total' ? STYLE.labelBold : STYLE.label) });
      if (row.unit) put(r, 1, { v: row.unit, s: sty(STYLE.unit) });
      const fmt = row.fmt ?? 'money';
      const k = (key: string) => rowOf(key);

      if (row.kind === 'scalar') {
        put(r, COL.firstAct, { v: row.scalar, s: sty(numStyle(id === 'assumptions' ? 'input' : 'formula', fmt)) });
        if (row.name) names.push({ id: `${id}_${row.name}`, name: row.name, ref: `'${name}'!$C$${r1}`, sheetId: scopeId });
        meta.set(`${id}!C${r1}`, { sheet: id, home, row, month: null });
        return;
      }
      if (row.key === 'bedshare') {
        put(r, COL.firstAct, { f: '=Beds/Total_beds', s: sty(numStyle('formula', 'num2')) });
        names.push({ id: `${id}_Bed_share`, name: 'Bed_share', ref: `'${name}'!$C$${r1}`, sheetId: scopeId });
        meta.set(`${id}!C${r1}`, { sheet: id, home, row, month: null });
        return;
      }
      // month cells
      MONTHS.forEach((m, j) => {
        const c = COL.firstAct + j, isAct = j < ACT.length, cl = L(c), prev = L(c - 1);
        meta.set(`${id}!${cl}${r1}`, { sheet: id, home, row, month: m });
        if (homeSheetNames) {
          // consolidated
          const link = (row as RowSpec & { link?: string }).link;
          const kind = row.kind === 'total' ? 'total' : 'formula';
          let f: string | null = null;
          if (link) { const srcRow = rowsBySheet.get('crp')!.findIndex((x) => x.key === link) + 1; f = '=' + homeSheetNames.map((s) => `'${s}'!${cl}${srcRow}`).join('+'); }
          const hr = (key: string) => rowsBySheet.get('crp')!.findIndex((x) => x.key === key) + 1;
          if (row.key === 'cash') f = '=' + homeSheetNames.map((s) => `'${s}'!${cl}${hr('cash')}`).join('+');
          if (row.key === 'rad') f = '=' + homeSheetNames.map((s) => `'${s}'!${cl}${hr('rad')}`).join('+');
          if (row.key === 'floor') f = `=Floor_pct/100*${cl}${k('rad')}`;
          if (row.key === 'headroom') f = `=${cl}${k('cash')}-${cl}${k('floor')}`;
          if (row.key === 'liqstatus') f = `=IF(${cl}${k('headroom')}<0,"Below floor","OK")`;
          if (f) put(r, c, { f, s: sty(row.kind === 'check' ? { ...numStyle(kind, fmt), ht: 3 } : numStyle(isAct ? 'actual' : kind, fmt)) });
          return;
        }
        if (isAct) {
          if (row.kind === 'check') {
            if (row.cellFormula) put(r, c, { f: row.cellFormula(cl, prev, k), s: sty({ ...numStyle('actual', fmt) }) });
            return;
          }
          const v = row.actual ? row.actual(m) : null;
          if (v !== null && v !== undefined && !(typeof v === 'number' && Number.isNaN(v))) put(r, c, { v, s: sty(numStyle('actual', fmt)) });
          return;
        }
        // forecast columns
        if (row.kind === 'input') {
          const v = src ? src.fc(m, row.driver!) : grpDrv(m, row.driver!);
          put(r, c, { v: Math.round(Number(v) * 10000) / 10000, s: sty(numStyle('input', fmt)) });
          return;
        }
        if (row.kind === 'value') {
          const v = row.key === 'days' ? boot.months.find((x) => x.month === m)!.days : row.actual ? row.actual(m) : null;
          if (v !== null && v !== undefined) put(r, c, { v: typeof v === 'number' ? Math.round(v * 100) / 100 : v, s: sty(numStyle(row.key === 'roster' ? 'input' : 'formula', fmt)) });
          return;
        }
        if (row.kind === 'total' && !row.formula) {
          // block total: SUM of the lines above back to the previous total/section (so inserted rows are included)
          let start = i - 1; while (start > 0 && !['section', 'total'].includes(rows[start - 1].kind)) start--;
          put(r, c, { f: `=SUM(${cl}${start + 1}:${cl}${r1 - 1})`, s: sty(numStyle('total', fmt)) });
          return;
        }
        if (row.cellFormula) { put(r, c, { f: row.cellFormula(cl, prev, k), s: sty(row.kind === 'check' ? { ...numStyle('formula', fmt), ht: 3 } : numStyle(row.kind === 'total' ? 'total' : 'formula', fmt)) }); return; }
        if (row.formula && c === COL.firstFc) put(r, c, { f: row.formula, s: sty(numStyle(row.kind === 'total' ? 'total' : 'formula', fmt)) });
        else if (row.formula) put(r, c, { s: sty(numStyle(row.kind === 'total' ? 'total' : 'formula', fmt)) });
      });
      // FY, budget, variance
      const a = `${L(COL.firstAct)}${r1}`, z = `${L(COL.lastFc)}${r1}`;
      const fy = row.fy ?? 'sum';
      const fyStyle = sty(numStyle('total', fmt));
      if (fy === 'sum') put(r, COL.fy, { f: `=SUM(${a}:${z})`, s: fyStyle });
      else if (fy === 'avg') put(r, COL.fy, { f: `=AVERAGE(${a}:${z})`, s: fyStyle });
      else if (fy === 'last') put(r, COL.fy, { f: `=${z}`, s: fyStyle });
      meta.set(`${id}!${L(COL.fy)}${r1}`, { sheet: id, home, row, month: 'FY' });
      if (row.budget !== undefined && row.budget !== null) {
        put(r, COL.budget, { v: Math.round(row.budget), s: sty(numStyle('budget', fmt)) });
        put(r, COL.var, { f: row.favourable === 'down' ? `=${L(COL.budget)}${r1}-${L(COL.fy)}${r1}` : `=${L(COL.fy)}${r1}-${L(COL.budget)}${r1}`, s: sty(numStyle('formula', fmt)) });
      } else if (homeSheetNames && (row as RowSpec & { link?: string }).link) {
        const link = (row as RowSpec & { link?: string }).link!;
        const srcRow = rowsBySheet.get('crp')!.findIndex((x) => x.key === link) + 1;
        put(r, COL.budget, { f: '=' + homeSheetNames.map((s) => `'${s}'!${L(COL.budget)}${srcRow}`).join('+'), s: sty(numStyle('budget', fmt)) });
        put(r, COL.var, { f: row.favourable === 'down' ? `=${L(COL.budget)}${r1}-${L(COL.fy)}${r1}` : `=${L(COL.fy)}${r1}-${L(COL.budget)}${r1}`, s: sty(numStyle('formula', fmt)) });
      }
      // named ranges over the forecast months (sheet-scoped on home tabs)
      if (row.name) names.push({ id: `${id}_${row.name}`, name: row.name, ref: `'${name}'!$G$${r1}:$N$${r1}`, sheetId: scopeId });
    });
    // seed the recursive rows' opening balance (Oct actual) for forecast formulas: already in column F
    sheets[id] = {
      id, name, rowCount: rows.length + 30, columnCount: COL.var + 4, cellData,
      defaultColumnWidth: 84, defaultRowHeight: 24,
      columnData: { 0: { w: 250 }, 1: { w: 82 }, [COL.fy]: { w: 96 }, [COL.budget]: { w: 96 }, [COL.var]: { w: 92 } },
      freeze: { xSplit: 2, ySplit: 4, startRow: 4, startColumn: 2 },
      showGridlines: 1, tabColor: home === 'GROUP' ? '#334155' : home ? '' : '#a8a29e',
    };
  }
}
