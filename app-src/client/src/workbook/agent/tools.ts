// The workbook agent's tools, executed in the browser against the live sheet (Univer) and the governed
// engine (the same TypeScript model the server and the SQL views agree with). Every figure the agent can
// quote comes out of here, formatted the way the screen shows it.
import { runScenario, withOverrides, type Bootstrap, type DriverInput, type PlanState, type ScenarioRun } from '../../../../shared/engine/model';
import { asOfMonth, budgetTotals, ebitdaBridge, kpis, periodMonths, PL_LINES, shiftYear, sumRows } from '../../../../shared/engine/analysis';
import { ebitdaFor, goalSeek, planOptions } from '../../../../shared/engine/solve';
import { DRIVER_LABEL, LINE_ACCOUNTS, lineVariance } from '../../../../shared/engine/variance';
import { money, num, pct } from '../../../../shared/engine/format';
import { ACT, COL, colLetter, FC, MONTHS, monLabel, type RowSpec, type WorkbookModel } from '../build';

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface Change { driver: string; homes: string[]; from: string; to: string; op: 'set' | 'add' | 'mul'; value: number }
export interface Comment { comment_id: string; sheet: string; cell: string; row_key: string; author: string; author_role: string; body: string; created_at: string }
export interface Audit { table_name: string; key_json: Record<string, string | null>; old_value: string | null; new_value: string | null; changed_by: string; changed_at: string }
export interface Inspect { title: string; ref: string; kind: string; valueText: string; formula: string | null; spilledFrom: string | null; source: string | null; reads: { name: string; text: string }[]; budgetText: string | null; home: string | null; driver: string | null; month: string | null; key: string | null }
export interface Suggestion { id: string; title: string; rationale: string; status: 'pending' | 'accepted' | 'rejected'; previewed?: boolean; alternativeTo?: string[]; note?: string; cells: { sheetId: string; row: number; col: number; old: number; next: number; home: string; driver: string; month: string }[]; effect?: Record<string, unknown> }

/** What the tools can reach: the workbook, the engine inputs and the app's write paths. */
export interface WbEnv {
  fwb: any; model: WorkbookModel; boot: Bootstrap; scenario: string;
  state: () => PlanState;
  pending: () => DriverInput[];                     // inputs implied by suggestions awaiting review
  specAt: (sheetId: string, row: number) => RowSpec | null;
  rowOf: (sheetId: string, key: string) => number;
  comments: () => Comment[]; audit: () => Audit[];
  sheetOnly: () => { sheetId: string; label: string; home: string }[];
  propose: (title: string, rationale: string, changes: Change[], apply: boolean) => Promise<Suggestion>;
  addRow: (r: { home: string; label: string; formula: string; section: string; from: string }) => { sheetId: string; row: number; formula: string } | null;
  makeScenario: (name: string, changes: Change[], description?: string) => Promise<string>;
  addComment: (sheetId: string, row: number, col: number, body: string) => Promise<void>;
  publish: () => Promise<number>;
  select: (sheetId: string, range: string) => void;
  recalc: () => Promise<void>;
}

const FY = [...ACT, ...FC];
const HOMES_ALL = (env: WbEnv) => env.boot.residences.map((r) => r.id);
const homeName = (env: WbEnv, h: string) => env.boot.residences.find((r) => r.id === h)?.name ?? h;
/** Signed change in words, for prose: "A$166K higher" / "A$204K lower". */
const chg = (v: number, up = 'higher', down = 'lower') => (Math.abs(v) < 0.5 ? 'no change' : v > 0 ? `${money(v)} ${up}` : `${money(-v)} ${down}`);
const isGroup = (d: string) => ['admin_fixed_pm', 'loan_repay_pm', 'interest_rate_pct'].includes(d);
const cellNum = (r: any): number => {
  const raw = r.getRawValue(); if (typeof raw === 'number') return raw;
  const t = String(r.getValue() ?? '').replace(/[,\s]/g, ''); const m = t.match(/^\((.*)\)$/);
  return Number(m ? `-${m[1]}` : t);
};

// ------------------------------------------------------------------ sheet addressing
export function resolveSheet(env: WbEnv, s: string): string {
  const q = String(s ?? '').trim().toLowerCase().replace(/^'|'$/g, '');
  const sheets: any[] = env.fwb.getSheets();
  const hit = sheets.find((w) => w.getSheetId() === q) ?? sheets.find((w) => w.getSheetName().toLowerCase() === q)
    ?? sheets.find((w) => w.getSheetName().toLowerCase().startsWith(q)) ?? sheets.find((w) => w.getSheetName().toLowerCase().includes(q))
    ?? sheets.find((w) => w.getSheetId() === q.slice(0, 3));
  if (!hit) throw new Error(`No tab "${s}". Tabs: ${sheets.map((w) => `${w.getSheetId()} (${w.getSheetName()})`).join(', ')}`);
  return hit.getSheetId();
}
const colIdx = (letters: string) => letters.toUpperCase().split('').reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
export function parseA1(a1: string) {
  const m = String(a1).toUpperCase().replace(/\$/g, '').match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
  if (!m) throw new Error(`Bad range "${a1}". Use A1 style, e.g. G40:N60.`);
  const r0 = Number(m[2]) - 1, c0 = colIdx(m[1]), r1 = m[4] ? Number(m[4]) - 1 : r0, c1 = m[3] ? colIdx(m[3]) : c0;
  return { r0: Math.min(r0, r1), r1: Math.max(r0, r1), c0: Math.min(c0, c1), c1: Math.max(c0, c1) };
}
const ref = (sheetId: string, row: number, col: number) => `${sheetId}!${colLetter(col)}${row + 1}`;
const monthOf = (col: number) => (col >= COL.firstAct && col <= COL.lastFc ? MONTHS[col - COL.firstAct] : null);
function colName(sheetId: string, c: number) {
  if (sheetId === 'versions') return null;
  if (c === COL.label) return 'label'; if (c === COL.unit) return 'unit';
  const m = monthOf(c); if (m) return `${monLabel(m)}${ACT.includes(m) ? ' (actual)' : ''}`;
  return c === COL.fy ? 'FY27' : c === COL.budget ? 'Budget' : c === COL.var ? 'Var' : colLetter(c);
}
function fmtCell(r: any, spec: RowSpec | null, col: number): string {
  const raw = r.getRawValue(); const disp = String(r.getValue() ?? '');
  if (typeof raw === 'string' && raw !== '' && Number.isNaN(Number(raw))) return raw;
  if (disp === '' && (raw === null || raw === undefined)) return '';
  const v = cellNum(r); if (!Number.isFinite(v)) return disp;
  const f = spec?.fmt ?? 'money';
  if (col === COL.var || f === 'money') return money(v);
  if (f === 'pct') return `${num(v, 1)}%`;
  return num(v, f === 'num0' ? 0 : f === 'num1' ? 1 : 2);
}
function rowKind(env: WbEnv, sheetId: string, row: number) {
  const spec = env.specAt(sheetId, row);
  if (!spec) return { spec, kind: env.sheetOnly().some((s) => s.sheetId === sheetId && s.label === label(env, sheetId, row)) ? 'sheet-only line (not yet published)' : 'user cell' };
  const k = spec.kind === 'input' ? 'input (blue, editable in forecast months)' : spec.kind === 'scalar' ? 'setting' : spec.kind === 'check' ? 'check' : spec.kind === 'total' ? 'total' : spec.kind === 'formula' || spec.kind === 'recursive' ? 'formula' : spec.kind;
  return { spec, kind: k };
}
const label = (env: WbEnv, sheetId: string, row: number) => String(env.fwb.getSheetBySheetId(sheetId).getRange(row, 0).getValue() ?? '');

// ------------------------------------------------------------------ engine helpers
const engState = (env: WbEnv, extra: DriverInput[] = []) => withOverrides(env.state(), [...env.pending(), ...extra]);
const run = (env: WbEnv, extra: DriverInput[] = []) => runScenario(env.boot, engState(env, extra), env.scenario);
const fyMonths = (env: WbEnv) => env.boot.months.filter((m) => m.fyYear === 2027).map((m) => m.month);

export function changesToInputs(env: WbEnv, changes: Change[], base: ScenarioRun, scenarioId = env.scenario): DriverInput[] {
  const out: DriverInput[] = [];
  for (const ch of changes) {
    if (!(ch.driver in DRIVER_LABEL) && ch.driver !== 'hired_fte' && !env.boot.drivers.some((d) => d.id === ch.driver)) throw new Error(`Unknown driver ${ch.driver}`);
    const homes = isGroup(ch.driver) ? ['ALL'] : (ch.homes ?? ['ALL']).map((h) => h.toUpperCase()).includes('ALL') ? HOMES_ALL(env) : ch.homes.map((h) => h.toUpperCase());
    for (const h of homes) for (const m of FC) {
      if (m < String(ch.from ?? FC[0]).slice(0, 10) || m > String(ch.to ?? FC.at(-1)).slice(0, 10)) continue;
      const cur = Number((base.resolved.get(`${m}|${h === 'ALL' ? HOMES_ALL(env)[0] : h}`)!.drivers as Record<string, number>)[ch.driver] ?? 0);
      const next = ch.op === 'set' ? ch.value : ch.op === 'add' ? cur + ch.value : cur * ch.value;
      out.push({ scenario_id: scenarioId, residence_id: h, month: m, driver_id: ch.driver, value: Math.round(next * 10000) / 10000 });
    }
  }
  return out;
}

function guardrails(env: WbEnv, r: ScenarioRun, home?: string) {
  const homes = home ? [home] : HOMES_ALL(env);
  const care = homes.map((h) => {
    const cs = r.care.filter((c) => c.residence_id === h && FC.includes(c.month));
    const low = cs.reduce((a, c) => (c.minutes < a.minutes ? c : a), cs[0]);
    const lowRn = cs.reduce((a, c) => (c.rn_minutes < a.rn_minutes ? c : a), cs[0]);
    const statusRow = env.rowOf(h.toLowerCase(), 'carestatus');
    return {
      home: h, name: homeName(env, h),
      months_below_target: cs.filter((c) => c.breach).map((c) => monLabel(c.month)),
      lowest_care_minutes: `${num(low.minutes, 1)} min/day in ${monLabel(low.month)} (target ${num(low.target, 1)})`,
      lowest_rn_minutes: `${num(lowRn.rn_minutes, 1)} min/day in ${monLabel(lowRn.month)} (target ${num(lowRn.rn_target, 1)})`,
      extra_fte_needed_at_worst: num(Math.max(...cs.map((c) => c.shortfall_fte)), 1),
      status_row: statusRow >= 0 ? `${h.toLowerCase()}!G${statusRow + 1}:N${statusRow + 1}` : undefined,
    };
  });
  const liq = r.liquidity.filter((l) => FC.includes(l.month));
  const lowL = liq.reduce((a, l) => (l.headroom < a.headroom ? l : a), liq[0]);
  const hr = env.rowOf('consolidated', 'headroom');
  return { care, liquidity: { lowest_headroom: money(lowL.headroom), month: monLabel(lowL.month), floor: money(lowL.floor), below_floor_months: liq.filter((l) => l.breach).map((l) => monLabel(l.month)), ref: hr >= 0 ? `consolidated!G${hr + 1}:N${hr + 1}` : undefined } };
}

export function effect(env: WbEnv, before: ScenarioRun, after: ScenarioRun) {
  const fy = fyMonths(env);
  const homes = HOMES_ALL(env).map((h) => ({ h, d: ebitdaFor(fy, h)(after) - ebitdaFor(fy, h)(before), a: ebitdaFor(fy, h)(after) }))
    .filter((x) => Math.abs(x.d) >= 1).map((x) => ({ home: x.h, fy27_ebitda_change: chg(x.d), fy27_ebitda_after: money(x.a), ref: `${x.h.toLowerCase()}!O${env.rowOf(x.h.toLowerCase(), 'ebitda') + 1}` }));
  const cash = (r: ScenarioRun) => r.all.filter((x) => x.month === '2027-06-01').reduce((a, x) => a + x.cash, 0);
  const g = guardrails(env, after);
  const gb = guardrails(env, before);
  return {
    by_home: homes,
    group_fy27_ebitda_change: chg(ebitdaFor(fy, null)(after) - ebitdaFor(fy, null)(before)),
    group_fy27_ebitda_after: money(ebitdaFor(fy, null)(after)),
    group_cash_30_jun_27_change: chg(cash(after) - cash(before)),
    care_minutes_after: g.care.filter((c) => c.months_below_target.length || gb.care.find((b) => b.home === c.home)!.months_below_target.length || homes.some((x) => x.home === c.home))
      .map((c) => ({ home: c.home, months_below_target: c.months_below_target.length ? c.months_below_target : 'none', lowest_care_minutes: c.lowest_care_minutes, lowest_rn_minutes: c.lowest_rn_minutes, status_row: c.status_row })),
    liquidity_after: g.liquidity,
  };
}

// ------------------------------------------------------------------ the cell inspector (also used by the UI)
export function inspectCell(env: WbEnv, sheetId: string, row: number, col: number): Inspect | null {
  const ws = env.fwb.getSheetBySheetId(sheetId); if (!ws) return null;
  const spec = env.specAt(sheetId, row);
  const cell = ws.getRange(row, col);
  const lab = String(ws.getRange(row, 0).getValue() ?? '') || `${colLetter(col)}${row + 1}`;
  const m = monthOf(col);
  const raw = cell.getRawValue(); const v = raw ?? (cell.getValue() || null);
  const dp = spec?.fmt === 'pct' || spec?.fmt === 'num1' ? 1 : spec?.fmt === 'num0' || spec?.fmt === 'money' ? 0 : 2;
  const fmt = (x: unknown) => (typeof x === 'number' ? (Math.abs(x) >= 1000 ? num(x, 0) : num(x, dp)) : String(x ?? ''));
  let formula: string | null = cell.getFormula() || null, spilledFrom: string | null = null;
  if (!formula && spec?.formula && m && FC.includes(m) && col !== COL.firstFc) { formula = ws.getRange(row, COL.firstFc).getFormula() || spec.formula; spilledFrom = `${colLetter(COL.firstFc)}${row + 1}`; }
  const isAct = m ? ACT.includes(m) : false;
  const kind = !spec ? (formula ? 'Your formula' : v !== undefined && v !== null && v !== '' ? 'Your value' : 'Empty cell')
    : isAct && spec.kind !== 'check' ? 'Closed actual' : spec.kind === 'input' ? 'Input' : spec.kind === 'scalar' ? 'Setting' : spec.key === 'roster' ? 'Operational data' : spec.kind === 'check' ? 'Check' : col === COL.budget ? 'Approved budget' : 'Formula';
  const source = kind === 'Closed actual' ? (spec?.account || ['rev', 'cost', 'ebitda', 'npbt'].includes(spec?.key ?? '') ? 'General ledger, October close (5 Nov 2026)' : 'Operations data: census, rosters, funding statements') : kind === 'Operational data' ? 'Roster system, rostered employed hours' : kind === 'Approved budget' ? 'FY27 budget, approved Jun 2026' : null;
  const reads: { name: string; text: string }[] = [];
  if (formula && m) {
    const rows = env.model.rowsBySheet.get(sheetId) ?? [];
    const ids = [...new Set(formula.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [])].filter((x) => !/^(IF|SUM|MAX|MIN|DATE|ROUND|AVERAGE)$/i.test(x));
    for (const id of ids) {
      const r = rows.find((x) => x.name === id);
      if (r) {
        const rr = env.rowOf(sheetId, r.key);
        if (rr >= 0) { const rg = ws.getRange(rr, r.kind === 'scalar' || r.key === 'bedshare' ? COL.firstAct : col); const rv = rg.getRawValue(); reads.push({ name: id, text: rv !== null && rv !== undefined ? fmt(rv) : String(rg.getValue() ?? '') }); }
      } else {
        const as = env.model.rowsBySheet.get('assumptions')?.find((x) => x.name === id);
        if (as) reads.push({ name: id, text: as.kind === 'scalar' ? fmt(as.scalar) : 'Assumptions' });
      }
    }
  }
  const budgetText = spec?.budget !== undefined && spec?.budget !== null ? money(spec.budget) : null;
  return { title: `${ws.getSheetName()} · ${lab}${m ? ` · ${monLabel(m)}` : col === COL.fy ? ' · FY27' : ''}`, ref: ref(sheetId, row, col), kind, valueText: fmt(v), formula, spilledFrom, source, reads, budgetText, home: sheetId === 'assumptions' ? 'ALL' : sheetId.length === 3 ? sheetId.toUpperCase() : null, driver: spec?.driver ?? null, month: m, key: spec?.key ?? null };
}
export const commentKey = (i: Pick<Inspect, 'home' | 'key' | 'month'>) => `${i.home}|${i.key}|${i.month ?? 'FY'}`;
export function historyFor(env: WbEnv, i: Inspect) {
  const audit = env.audit();
  return i.driver ? audit.filter((a) => a.table_name === 'driver_input' && a.key_json?.driver_id === i.driver && a.key_json?.residence_id === i.home && (!i.month || a.key_json?.month === i.month))
    : audit.filter((a) => a.table_name === 'sheet' && a.key_json?.label && i.title.includes(String(a.key_json.label)));
}

// ------------------------------------------------------------------ tools
type Args = Record<string, any>;
const cap = <T,>(xs: T[], n: number) => (xs.length > n ? xs.slice(0, n) : xs);

export async function runTool(name: string, a: Args, env: WbEnv): Promise<unknown> {
  switch (name) {
    case 'read_range': {
      const sid = resolveSheet(env, a.sheet); const ws = env.fwb.getSheetBySheetId(sid);
      const { r0, r1, c0, c1 } = parseA1(a.range ?? 'A1:Q90');
      const maxR = Math.min(r1, ws.getMaxRows() - 1, r0 + 79);
      const rows: unknown[] = [];
      const headerRow = sid === 'versions' ? 3 : -1;
      const vHead = (c: number) => (sid === 'versions' ? String(ws.getRange(3, c).getValue() ?? '') || colLetter(c) : colName(sid, c));
      for (let r = r0; r <= maxR; r++) {
        if (r === headerRow) continue;
        const lab = label(env, sid, r); if (!lab) continue;
        const { spec, kind } = rowKind(env, sid, r);
        if (spec && ['title', 'subtitle', 'header', 'status'].includes(spec.kind)) continue;
        if (spec?.kind === 'section') { rows.push({ section: lab }); continue; }
        const values: Record<string, string> = {};
        for (let c = Math.max(c0, 2); c <= c1; c++) { const h = vHead(c); if (!h) continue; const t = fmtCell(ws.getRange(r, c), sid === 'versions' ? null : spec, c); if (t !== '') values[h] = t; }
        rows.push({ ref: `${sid}!A${r + 1}`, label: lab, unit: String(ws.getRange(r, 1).getValue() ?? '') || undefined, kind: sid === 'versions' ? 'version measure' : kind, values });
      }
      return { tab: ws.getSheetName(), sheet: sid, range: `${colLetter(c0)}${r0 + 1}:${colLetter(c1)}${maxR + 1}`, columns: 'C-F Jul-Oct 26 actuals, G-N Nov 26-Jun 27 forecast, O FY27, P Budget, Q Var (positive = favourable)', rows, truncated: maxR < r1 && maxR < ws.getMaxRows() - 1 ? `Stopped at row ${maxR + 1}; read further if needed.` : undefined };
    }
    case 'find_rows': {
      const words = String(a.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const sheets = a.sheet ? [resolveSheet(env, a.sheet)] : (env.fwb.getSheets() as any[]).map((w) => w.getSheetId());
      const hits: unknown[] = [];
      for (const sid of sheets) {
        const ws = env.fwb.getSheetBySheetId(sid);
        for (let r = 0, n = ws.getMaxRows(); r < n && hits.length < 30; r++) {
          const lab = label(env, sid, r); if (!lab) continue;
          if (!words.every((w) => lab.toLowerCase().includes(w))) continue;
          const { spec, kind } = rowKind(env, sid, r);
          if (spec && ['title', 'subtitle', 'header', 'status', 'section'].includes(spec.kind)) continue;
          const v = (c: number) => fmtCell(ws.getRange(r, c), spec, c) || undefined;
          hits.push({ tab: ws.getSheetName(), ref: `${sid}!A${r + 1}`, label: lab, unit: String(ws.getRange(r, 1).getValue() ?? '') || undefined, kind, FY27: sid === 'versions' ? undefined : v(COL.fy), Budget: sid === 'versions' ? undefined : v(COL.budget), Var: sid === 'versions' ? undefined : v(COL.var) });
        }
      }
      return { matches: hits, note: hits.length ? undefined : 'No rows matched. Try fewer or different words.' };
    }
    case 'trace_cell': {
      const sid = resolveSheet(env, a.sheet); const { r0, c0 } = parseA1(a.cell);
      const i = inspectCell(env, sid, r0, c0); if (!i) throw new Error('No such cell');
      const comments = env.comments().filter((c) => c.cell === commentKey(i)).map((c) => ({ author: c.author, role: c.author_role, body: c.body, when: c.created_at.slice(0, 10) }));
      const history = historyFor(env, i).slice(0, 8).map((h) => ({ from: h.old_value ?? 'October forecast', to: h.new_value, by: h.changed_by, when: h.changed_at.slice(0, 16).replace('T', ' ') }));
      return { cell: i.ref, title: i.title, kind: i.kind, value: i.valueText, formula: i.formula ?? undefined, spills_from: i.spilledFrom ?? undefined, reads: i.reads, source: i.source ?? undefined, fy27_budget: i.budgetText ?? undefined, comments, history };
    }
    case 'explain_variance': {
      const h = String(a.home ?? '').toUpperCase(); if (!HOMES_ALL(env).includes(h)) throw new Error(`Unknown home ${a.home}`);
      const ln = String(a.line ?? 'EBITDA').toLowerCase();
      let accounts: string[]; let ebitdaSign = false; let lineName: string; let key: string;
      if (/ebitda|profit/.test(ln)) { accounts = LINE_ACCOUNTS; ebitdaSign = true; lineName = 'EBITDA'; key = 'ebitda'; }
      else if (/total revenue|^revenue/.test(ln)) { accounts = LINE_ACCOUNTS.filter((x) => x.startsWith('REV')); lineName = 'Total revenue'; key = 'rev'; }
      else if (/total cost|^costs?$|expenses/.test(ln)) { accounts = LINE_ACCOUNTS.filter((x) => x.startsWith('EXP')); lineName = 'Total costs'; key = 'cost'; }
      else {
        const l = PL_LINES.find((x) => x.id.toLowerCase() === ln || x.name.toLowerCase() === ln) ?? PL_LINES.find((x) => (x.kind === 'rev' || x.kind === 'exp') && (x.name.toLowerCase().includes(ln) || ln.includes(x.name.toLowerCase().split(' ')[0])));
        if (!l || !(l.kind === 'rev' || l.kind === 'exp')) throw new Error(`Unknown line "${a.line}". Use EBITDA, Total revenue, Total costs or one of: ${PL_LINES.filter((x) => x.kind === 'rev' || x.kind === 'exp').map((x) => x.name).join(', ')}`);
        accounts = [l.id]; lineName = l.name; key = env.model.rowsBySheet.get(h.toLowerCase())!.find((r) => r.account === l.id)!.key;
      }
      const months = a.period === 'forecast' ? FC : a.period === 'actuals' ? ACT : FY;
      const r = run(env);
      const v = lineVariance(env.boot, r, h, accounts as never, months, ebitdaSign);
      const isCost = !ebitdaSign && accounts.every((x) => x.startsWith('EXP'));
      const diff = v.reported - v.budget;
      const unit = (d: string) => env.boot.drivers.find((x) => x.id === d)?.unit ?? '';
      const fmtD = (d: string, x: number) => { const u = unit(d); return /%/.test(u) || d.endsWith('_pct') ? `${num(x, 1)}%` : /month/.test(u) || d.endsWith('_pm') ? `${money(x)}/month` : /^A\$/.test(u) ? `A$${num(x, 2)}${u.replace(/^A\$/, '').replace('OBD', 'bed day')}` : `${num(x, 2)} ${u}`.trim(); };
      const row = env.rowOf(h.toLowerCase(), key);
      return {
        home: h, name: homeName(env, h), line: lineName, period: a.period === 'forecast' ? 'Nov 26-Jun 27 forecast' : a.period === 'actuals' ? 'Jul-Oct 26 actuals' : 'FY27 (Jul-Oct actuals + Nov-Jun forecast)',
        this_version: money(v.reported), budget: money(v.budget),
        variance: isCost ? (diff > 0 ? `${money(diff)} over budget (unfavourable)` : `${money(-diff)} under budget (favourable)`) : (diff < 0 ? `${money(-diff)} below budget (unfavourable)` : `${money(diff)} above budget (favourable)`),
        ref: row >= 0 ? `${h.toLowerCase()}!O${row + 1}` : undefined,
        by_driver: v.steps.slice(0, 8).map((s) => ({
          driver: s.label, budget_assumed: fmtD(s.driver, s.budgetAvg), this_version: fmtD(s.driver, s.versionAvg),
          effect: isCost ? (s.impact > 0 ? `adds ${money(s.impact)} to cost` : `saves ${money(-s.impact)}`) : (s.impact < 0 ? `${money(-s.impact)} lower ${ebitdaSign ? 'EBITDA' : lineName}` : `${money(s.impact)} higher ${ebitdaSign ? 'EBITDA' : lineName}`),
          input_row: (() => { const k = env.model.rowsBySheet.get(h.toLowerCase())?.find((x) => x.driver === s.driver)?.key; const rr = k ? env.rowOf(h.toLowerCase(), k) : -1; return rr >= 0 ? `${h.toLowerCase()}!G${rr + 1}:N${rr + 1}` : undefined; })(),
        })),
        not_explained_by_drivers: money(Math.abs(v.other)),
        method: 'Sequential substitution on the governed model: start from the budget drivers, swap in this version\'s drivers one at a time (volume first). Averages are across the period. "Not explained" = closed actuals vs model and budget rounding.',
        excludes: env.sheetOnly().length ? 'Sheet-only lines that are not yet published' : undefined,
      };
    }
    case 'check_guardrails': {
      const h = a.home ? String(a.home).toUpperCase() : undefined;
      const g = guardrails(env, run(env), h);
      return { as_of: env.pending().length ? 'workbook including pending suggestions' : 'workbook as saved', ...g };
    }
    case 'what_if': {
      const before = runScenario(env.boot, env.state(), env.scenario);
      const inputs = changesToInputs(env, a.changes ?? [], before);
      return { tested: inputs.length + ' driver cells', basis: 'the saved version (pending suggestions excluded)', ...effect(env, before, runScenario(env.boot, withOverrides(env.state(), inputs), env.scenario)), note: 'Nothing in the sheet has changed.' };
    }
    case 'plan_options': {
      const h = String(a.home ?? '').toUpperCase(); if (!HOMES_ALL(env).includes(h)) throw new Error(`Unknown home ${a.home}`);
      const fy = fyMonths(env); const st = env.state(); const r = runScenario(env.boot, st, env.scenario);
      const shortfall = budgetTotals(env.boot, fy, [h]).EBITDA - ebitdaFor(fy, h)(r);
      const gap = Number(a.gap ?? shortfall);
      if (!(gap > 0)) return { home: h, message: `${homeName(env, h)} is not behind its FY27 budget EBITDA, so there is no gap to recover.`, fy27_vs_budget: chg(-shortfall, 'above budget', 'below budget') };
      const from = String(a.from ?? '2027-01-01').slice(0, 10);
      const months = FC.filter((m) => m >= from);
      const opts = planOptions({ boot: env.boot, state: st, scenarioId: env.scenario, home: h, months, goalMonths: fy, gap, constraints: { maxHiredFte: a.max_hired_fte ?? 8, keepOccupancy: !!a.keep_occupancy } });
      const what = (o: (typeof opts)[number]) => o.levers.filter((l) => Math.abs(l.value) > 1e-6).map((l) => l.driver === 'hired_fte' ? `${num(l.value, 1)} extra employed FTE` : l.driver === 'agency_share_pct' ? `agency share ${l.value < 0 ? 'down' : 'up'} ${num(Math.abs(l.value), 1)} pts` : l.driver === 'occupancy_pct' ? `occupancy up ${num(l.value, 1)} pts` : `${DRIVER_LABEL[l.driver] ?? l.driver} ${num(l.value, 2)}`).join(' and ') + ` from ${monLabel(from)}`;
      return {
        home: h, name: homeName(env, h), gap_to_recover: money(gap), gap_basis: a.gap ? 'as requested' : 'FY27 EBITDA shortfall against budget',
        options: opts.map((o) => ({
          option: o.id, label: o.label, what: what(o), ebitda_gain_fy27: money(o.ebitdaGain), closes_gap: pct(o.closesPct, 0), within_guardrails: o.feasible,
          lowest_care_minutes: `${num(o.care.minMinutes, 1)} (target ${num(o.care.target, 1)})`, lowest_rn_minutes: `${num(o.care.minRn, 1)} (target ${num(o.care.rnTarget, 1)})`,
          lowest_liquidity_headroom: money(o.liquidityMinHeadroom), note: o.note,
          changes: o.levers.filter((l) => Math.abs(l.value) > 1e-6).map((l) => ({ driver: l.driver, homes: [h], from, to: FC.at(-1), op: l.mode === 'delta' ? 'add' : 'set', value: Math.round(l.value * 100) / 100 })),
        })),
        basis: 'the saved version (pending suggestions excluded)',
        use: 'Pass an option\'s changes to propose_inputs to put it in the sheet. Options are alternatives to each other and to any pending suggestion on the same cells.',
      };
    }
    case 'goal_seek': {
      const h = String(a.home ?? '').toUpperCase(); if (!HOMES_ALL(env).includes(h)) throw new Error(`Unknown home ${a.home}`);
      const dim = env.boot.drivers.find((d) => d.id === a.driver); if (!dim && a.driver !== 'hired_fte') throw new Error(`Unknown driver ${a.driver}`);
      const fy = fyMonths(env); const st = env.state();
      const from = String(a.from ?? '2027-01-01').slice(0, 10), to = String(a.to ?? '2027-06-01').slice(0, 10);
      const months = FC.filter((m) => m >= from && m <= to);
      const target = Number(a.target_ebitda ?? budgetTotals(env.boot, fy, [h]).EBITDA);
      const lo = dim?.min ?? 0, hi = dim?.max ?? 30;
      const g = goalSeek(env.boot, st, env.scenario, { driver: a.driver, home: h, months, mode: 'absolute' }, ebitdaFor(fy, h), target, lo, hi);
      const after = runScenario(env.boot, withOverrides(st, g.inputs), env.scenario);
      const care = guardrails(env, after, h).care[0];
      return {
        home: h, driver: DRIVER_LABEL[a.driver] ?? a.driver, months: `${monLabel(from)}-${monLabel(to)}`, target_fy27_ebitda: money(target),
        value_needed: g.reachable ? num(g.value, 2) : undefined, reachable: g.reachable, closest_value: g.reachable ? undefined : num(g.value, 2), fy27_ebitda_at_that_value: money(g.achieved),
        care_minutes_at_that_value: { months_below_target: care.months_below_target.length ? care.months_below_target : 'none', lowest: care.lowest_care_minutes },
        changes: [{ driver: a.driver, homes: [h], from, to, op: 'set', value: Math.round(g.value * 100) / 100 }],
      };
    }
    case 'compare_versions': {
      const ws = env.fwb.getSheetBySheetId('versions');
      const heads: { c: number; name: string }[] = [];
      for (let c = 1; c < 10; c++) { const n = String(ws.getRange(3, c).getValue() ?? ''); if (n) heads.push({ c, name: n }); }
      const measures = [];
      for (let r = 4; r < 10; r++) {
        const lab = label(env, 'versions', r); if (!lab) continue;
        const vals: Record<string, string> = {};
        for (const h of heads) { const cell = ws.getRange(r, h.c); const t = String(cell.getValue() ?? ''); vals[h.name] = t === '–' || t === '' ? '–' : money(cellNum(cell)); }
        measures.push({ measure: lab, ref: `versions!A${r + 1}`, ...vals });
      }
      return { versions: heads.map((h) => h.name), measures, note: 'Budget and October forecast are stored; the November reforecast column is live formulas into this workbook.' };
    }
    case 'leading_indicators': {
      const h = String(a.home ?? 'CRP').toUpperCase();
      const r = await fetch(`/api/agent/signals?home=${encodeURIComponent(h)}`); const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? 'signals failed');
      return j;
    }
    case 'read_pack': {
      // the CFO pack: closed actuals (Base plan after for FY), as the Pack page shows them
      const mode = (['MONTH', 'YTD', 'FY'].includes(String(a.mode)) ? a.mode : 'YTD') as 'MONTH' | 'YTD' | 'FY';
      const h = a.home && String(a.home).toUpperCase() !== 'ALL' ? String(a.home).toUpperCase() : null;
      const asOf = asOfMonth(env.boot); const months = periodMonths(env.boot, asOf, mode); const homes = h ? [h] : null;
      const r = runScenario(env.boot, env.state(), 'BASE');
      const t = sumRows(r.all, months, homes), bud = budgetTotals(env.boot, months, homes), py = sumRows(r.all, months.map((m) => shiftYear(m, -1)), homes);
      const k = kpis(t), kp = kpis(py);
      const vs = (x: number, y: number) => chg(x - y, 'above', 'below');
      const bridge = ebitdaBridge(env.boot, r, months, homes, 6);
      const c = await fetch(`/api/commentary?period=${asOf.slice(0, 7)}&scope=${h ?? 'ALL'}&mode=${mode}`).then((x) => x.json()).catch(() => null) as null | { headline: string; sentences: { text: string }[]; source: string; edited_by?: string };
      return {
        pack: `${monLabel(asOf)} pack`, period: mode === 'MONTH' ? monLabel(asOf) : mode === 'YTD' ? `FY27 to ${monLabel(asOf)}` : 'FY27 (actuals to Oct, October forecast after)', scope: h ? homeName(env, h) : 'All homes',
        revenue: money(t.REVENUE), revenue_vs_budget: vs(t.REVENUE, bud.REVENUE),
        ebitda: money(t.EBITDA), ebitda_vs_budget: vs(t.EBITDA, bud.EBITDA), margin: pct(k.margin), occupancy: pct(k.occupancy), occupancy_vs_last_year: `${num(k.occupancy - kp.occupancy, 1)} pts`,
        labour_pct_revenue: pct(k.labourPct), cash: money(t.cash), rad_liability: money(t.rad),
        ebitda_bridge: { budget: money(bridge.budget), moves: bridge.steps.map((st) => ({ home: st.homeName, line: st.lineName, effect: chg(st.impact) })), all_other: chg(bridge.other), actual: money(bridge.actual) },
        commentary: c ? { headline: c.headline, sentences: c.sentences.map((x) => x.text), by: c.source === 'edited' ? `edited by ${c.edited_by}` : 'drafted by the overnight close check' } : 'Not drafted yet: open the Pack page to draft it.',
      };
    }
    case 'read_inbox': {
      const cards = await fetch('/api/inbox').then((x) => x.json()) as { card_id: string; kind: string; severity: string; status: string; residence_id: string; title: string; signal: string; impact: Record<string, number | string>; chosen_option: string | null; approved_by: string | null; options: { option_id: string; label: string; summary: string; impact?: { ebitdaGain?: number; closesPct?: number; feasible?: boolean } }[]; actions: { kind: string; title: string; status: string }[] }[];
      const pick = a.card ? cards.filter((c) => c.card_id === a.card) : cards;
      return {
        cards: pick.map((c) => ({
          card: c.card_id, title: c.title, home: homeName(env, c.residence_id), type: c.severity === 'decision' ? 'needs a decision' : 'for information', status: c.status,
          fy27_ebitda_at_risk: typeof c.impact?.ebitdaFy27 === 'number' ? chg(Number(c.impact.ebitdaFy27)) : undefined,
          signal: c.signal || undefined,
          options: c.options.map((o) => ({ option: o.option_id, label: o.label, what: o.summary, ebitda_gain: o.impact?.ebitdaGain !== undefined ? money(o.impact.ebitdaGain) : undefined, closes_gap: o.impact?.closesPct !== undefined ? pct(o.impact.closesPct, 0) : undefined, within_guardrails: o.impact?.feasible })),
          decided: c.chosen_option ? `option ${c.chosen_option} by ${c.approved_by}` : undefined,
          drafted_follow_ups: c.actions.map((x) => x.title),
        })),
        note: 'Approving a card is done by the user on the Inbox page; it creates an approved scenario and drafts follow-ups.',
      };
    }
    case 'ask_genie': {
      const r = await fetch('/api/agent/genie', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: String(a.question ?? '') }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error ?? 'Genie failed');
      return j;
    }
    case 'select_range': {
      const sid = resolveSheet(env, a.sheet); parseA1(a.range); env.select(sid, a.range);
      return { shown: `${sid}!${String(a.range).toUpperCase()}` };
    }
    case 'propose_inputs': {
      const s = await env.propose(String(a.title ?? 'Suggested change'), String(a.rationale ?? ''), a.changes ?? [], !!a.__apply);
      return { suggestion_id: s.id, alternative_to: s.alternativeTo?.length ? s.alternativeTo : undefined, status: s.status === 'accepted' ? 'applied and saved to this version' : 'suggested: purple cells in the sheet, awaiting the user\'s Accept or Reject', cells_changed: s.cells.length, tabs: [...new Set(s.cells.map((c) => c.sheetId))], months: `${monLabel(s.cells[0]?.month ?? FC[0])}-${monLabel(s.cells.at(-1)?.month ?? FC.at(-1)!)}`, effect: s.effect };
    }
    case 'add_row': {
      const before = run(env);
      const out = env.addRow({ home: String(a.home).toUpperCase(), label: a.label, formula: a.formula, section: a.section ?? 'costs', from: a.from ?? '2027-01-01' });
      if (!out) throw new Error('Could not add the row there.');
      await env.recalc();
      const ws = env.fwb.getSheetBySheetId(out.sheetId);
      void before;
      return { added: `${out.sheetId}!A${out.row + 1}`, formula: out.formula, fy27_total: money(cellNum(ws.getRange(out.row, COL.fy))), monthly_from: fmtCell(ws.getRange(out.row, COL.lastFc), null, COL.lastFc), status: 'Sheet-only line: it flows into EBITDA, Consolidated and cash in the sheet; publish to include it in the governed model.' };
    }
    case 'create_version': {
      const sid = await env.makeScenario(String(a.name), a.changes ?? [], a.description);
      const st = env.state(); const fy = fyMonths(env);
      const live = runScenario(env.boot, engState(env), env.scenario), v = runScenario(env.boot, st, sid);
      return { created: a.name, scenario_id: sid, fy27_ebitda: money(ebitdaFor(fy, null)(v)), fy27_ebitda_vs_live_reforecast: chg(ebitdaFor(fy, null)(v) - ebitdaFor(fy, null)(live)), where: 'New column on the Versions tab' };
    }
    case 'add_comment': {
      const sid = resolveSheet(env, a.sheet); const { r0, c0 } = parseA1(a.cell);
      await env.addComment(sid, r0, c0, String(a.body ?? '').slice(0, 800));
      return { commented: `${sid}!${String(a.cell).toUpperCase()}`, author: 'Assistant' };
    }
    case 'publish_sheet_lines': {
      const n = await env.publish();
      return n ? { published: n, status: 'Now part of the governed model: Genie, the pack and the SQL views include it.' } : { published: 0, status: 'There were no sheet-only lines to publish.' };
    }
    default: throw new Error(`Unknown tool ${name}`);
  }
}
void cap;
