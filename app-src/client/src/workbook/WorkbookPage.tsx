import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US';
import { UniverSheetsThreadCommentPreset } from '@univerjs/preset-sheets-thread-comment';
import UniverPresetSheetsThreadCommentEnUS from '@univerjs/preset-sheets-thread-comment/locales/en-US';
import { UniverSheetsConditionalFormattingPreset } from '@univerjs/preset-sheets-conditional-formatting';
import UniverPresetSheetsConditionalFormattingEnUS from '@univerjs/preset-sheets-conditional-formatting/locales/en-US';
import { createUniver, LocaleType, mergeLocales } from '@univerjs/presets';
import { IDefinedNamesService } from '@univerjs/engine-formula';
import '@univerjs/preset-sheets-core/lib/index.css';
import '@univerjs/preset-sheets-thread-comment/lib/index.css';
import '@univerjs/preset-sheets-conditional-formatting/lib/index.css';
import { Check, CircleAlert, Loader2 } from 'lucide-react';
import { runScenario, withOverrides, type DriverInput } from '../../../shared/engine/model';
import { money } from '../../../shared/engine/format';
import { api, usePlan } from '@/lib/plan';
import { cn } from '@/lib/utils';
import { ACT, buildWorkbook, COL, colLetter, FC, MONTHS, monLabel, type NameDef, type RowSpec } from './build';
import { AgentPane } from './agent/AgentPane';
import { changesToInputs, commentKey, effect, inspectCell, resolveSheet, type Audit, type Change, type Comment, type Suggestion, type WbEnv } from './agent/tools';

/* eslint-disable @typescript-eslint/no-explicit-any */
type API = any;
const SCENARIO = 'REFORECAST';
/** Numeric value of a cell, including spilled cells (which expose only their display text). */
export function cellNum(r: any): number {
  const raw = r.getRawValue();
  if (typeof raw === 'number') return raw;
  const t = String(r.getValue() ?? '').replace(/[,\s]/g, '');
  const m = t.match(/^\((.*)\)$/);
  return Number(m ? `-${m[1]}` : t);
}
const LOCK_ACTUAL = 'Closed actual: from the general ledger and operations data, closed 5 Nov 2026.';

interface Sel { sheetId: string; sheetName: string; row: number; col: number }

export function WorkbookPage() {
  const { boot, state, saveDrivers, createScenario, refreshState } = usePlan();
  const host = useRef<HTMLDivElement>(null);
  const apiRef = useRef<{ univer: any; univerAPI: API; fwb: any } | null>(null);
  const model = useMemo(() => buildWorkbook(boot, state, SCENARIO), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [ready, setReady] = useState(false);
  const [sel, setSel] = useState<Sel | null>(null);
  const [tick, setTick] = useState(0);
  const [toast, setToast] = useState<{ text: string; tone: 'info' | 'bad' | 'good' } | null>(null);
  const [saving, setSaving] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [comments, setComments] = useState<Comment[]>([]);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [sheetOnly, setSheetOnly] = useState<{ sheetId: string; label: string; home: string; account: string; values: Record<string, number> }[]>([]);
  const stateRef = useRef(state); stateRef.current = state;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdSave = useRef(false); // true while agent suggestions are previewed in the sheet

  // The workbook stays mounted on every page; links from other pages arrive as /?sheet=<tab>
  const location = useLocation(); const navigate = useNavigate();
  const pathRef = useRef(location.pathname); pathRef.current = location.pathname;
  const toWorkbook = () => { if (pathRef.current !== '/') navigate('/'); };
  useEffect(() => {
    const want = new URLSearchParams(location.search).get('sheet'); const fwb = apiRef.current?.fwb;
    if (want && fwb?.getSheetBySheetId(want)) fwb.setActiveSheet(fwb.getSheetBySheetId(want));
  }, [location.search]);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setSlot(document.getElementById('agent-slot')); }, []);

  const flash = useCallback((text: string, tone: 'info' | 'bad' | 'good' = 'info') => { setToast({ text, tone }); setTimeout(() => setToast((t) => (t?.text === text ? null : t)), 4500); }, []);

  // ---------------------------------------------------------------- row lookup (robust to inserted rows)
  const specAt = useCallback((sheetId: string, row: number): RowSpec | null => {
    const fwb = apiRef.current?.fwb; if (!fwb) return null;
    const ws = fwb.getSheetBySheetId(sheetId); if (!ws) return null;
    const label = String(ws.getRange(row, 0).getValue() ?? ''), unit = String(ws.getRange(row, 1).getValue() ?? '');
    return model.rowsBySheet.get(sheetId)?.find((r) => r.label === label && (r.unit ?? '') === unit && r.kind !== 'title' && r.kind !== 'subtitle') ?? null;
  }, [model]);
  const rowOf = useCallback((sheetId: string, key: string): number => {
    const fwb = apiRef.current?.fwb; const ws = fwb?.getSheetBySheetId(sheetId); const spec = model.rowsBySheet.get(sheetId)?.find((r) => r.key === key);
    if (!ws || !spec) return -1;
    for (let r = 0, n = ws.getMaxRows(); r < n; r++) { if (String(ws.getRange(r, 0).getValue() ?? '') === spec.label && String(ws.getRange(r, 1).getValue() ?? '') === (spec.unit ?? '')) return r; }
    return -1;
  }, [model]);
  const homeOf = (sheetId: string) => (sheetId === 'assumptions' ? 'ALL' : sheetId === 'consolidated' || sheetId === 'versions' ? null : sheetId.toUpperCase());
  const monthOf = (col: number) => (col >= COL.firstAct && col <= COL.lastFc ? MONTHS[col - COL.firstAct] : null);

  // ---------------------------------------------------------------- persistence
  const saveSnapshot = useCallback(() => {
    if (holdSave.current) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    setSaving('saving');
    saveTimer.current = setTimeout(async () => {
      const a = apiRef.current; if (!a) return;
      const dns = a.univer.__getInjector().get(IDefinedNamesService);
      const map = dns.getDefinedNameMap('fy27-forecast') ?? {};
      const names: NameDef[] = Object.values(map).map((n: any) => ({ id: n.id, name: n.name, ref: n.formulaOrRefString, sheetId: n.localSheetId ?? null }));
      try { await api('/api/workbook', { method: 'PUT', json: { scenario: SCENARIO, snapshot: a.fwb.save(), names } }); setSaving('saved'); } catch { setSaving('idle'); }
    }, 1200);
  }, []);

  // ---------------------------------------------------------------- mount Univer
  useEffect(() => {
    const el = host.current!; let disposed = false;
    const container = document.createElement('div'); container.style.height = '100%'; el.append(container);
    const { univer, univerAPI } = createUniver({
      locale: LocaleType.EN_US,
      locales: { [LocaleType.EN_US]: mergeLocales(UniverPresetSheetsCoreEnUS, UniverPresetSheetsThreadCommentEnUS, UniverPresetSheetsConditionalFormattingEnUS) },
      presets: [UniverSheetsCorePreset({ container, header: true, toolbar: true, footer: { sheetBar: true, statisticBar: true, menus: false, zoomSlider: true } }), UniverSheetsThreadCommentPreset(), UniverSheetsConditionalFormattingPreset()],
    });
    (async () => {
      const saved = await api<{ snapshot: unknown; names: NameDef[] } | null>(`/api/workbook?scenario=${SCENARIO}`).catch(() => null);
      if (disposed) return;
      const fwb = univerAPI.createWorkbook((saved?.snapshot ?? model.data) as never);
      const dns = univer.__getInjector().get(IDefinedNamesService);
      for (const n of saved?.names ?? model.names) dns.registerDefinedName('fy27-forecast', { id: n.id, name: n.name, formulaOrRefString: n.ref, localSheetId: n.sheetId ?? undefined });
      apiRef.current = { univer, univerAPI, fwb };
      (window as unknown as { __wb: unknown }).__wb = { univer, univerAPI, fwb, model };
      univerAPI.getFormula().executeCalculation();
      if (!saved) await decorateFresh(univerAPI, fwb);
      fillVersions(fwb);
      const want = new URLSearchParams(window.location.search).get('sheet') ?? 'crp';
      fwb.setActiveSheet(fwb.getSheetBySheetId(want) ?? fwb.getSheetBySheetId('crp')!);
      setReady(true);
      setComments(await api<Comment[]>(`/api/workbook/comments?scenario=${SCENARIO}`).catch(() => []));

      univerAPI.addEvent(univerAPI.Event.SelectionChanged, (p: any) => {
        const r = p.selections?.[0]; if (!r) return;
        setSel({ sheetId: p.worksheet.getSheetId(), sheetName: p.worksheet.getSheetName(), row: r.startRow, col: r.startColumn });
      });
      univerAPI.addEvent(univerAPI.Event.BeforeSheetEditStart, (p: any) => {
        const why = lockReason(p.worksheet.getSheetId(), p.row, p.column);
        if (why) { p.cancel = true; flash(why, 'info'); }
      });
      univerAPI.addEvent(univerAPI.Event.SheetEditEnded, (p: any) => { void onEdited(p.worksheet.getSheetId(), p.row, p.column); });
      univerAPI.addEvent(univerAPI.Event.SheetValueChanged, () => { saveSnapshot(); });
      // re-run the governed-model check and the inspector once the formula engine has applied results
      univerAPI.getFormula().calculationEnd(() => { setTimeout(() => setTick((t) => t + 1), 50); });
      await univerAPI.getFormula().onCalculationResultApplied?.(8000).catch?.(() => {});
      setTick((t) => t + 1);
    })();
    return () => { disposed = true; queueMicrotask(() => { univer.dispose(); container.remove(); }); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // first build only: conditional formatting for checks, comments from Lakebase
  async function decorateFresh(univerAPI: API, fwb: any) {
    for (const sid of [...model.homes.map((h) => h.toLowerCase()), 'consolidated']) {
      const ws = fwb.getSheetBySheetId(sid);
      const rows = model.rowsBySheet.get(sid)!;
      for (const key of ['carestatus', 'liqstatus', 'bscheck']) {
        const i = rows.findIndex((r) => r.key === key); if (i < 0) continue;
        const range = ws.getRange(i, COL.firstAct, 1, MONTHS.length);
        if (key === 'bscheck') {
          ws.addConditionalFormattingRule(ws.newConditionalFormattingRule().whenNumberNotEqualTo(0).setBackground('#fde8e8').setFontColor('#b42318').setRanges([range.getRange()]).build());
          ws.addConditionalFormattingRule(ws.newConditionalFormattingRule().whenNumberEqualTo(0).setFontColor('#15803d').setRanges([range.getRange()]).build());
        } else {
          ws.addConditionalFormattingRule(ws.newConditionalFormattingRule().whenTextContains('below').setBackground('#fde8e8').setFontColor('#b42318').setRanges([range.getRange()]).build());
          ws.addConditionalFormattingRule(ws.newConditionalFormattingRule().whenTextContains('Below').setBackground('#fde8e8').setFontColor('#b42318').setRanges([range.getRange()]).build());
          ws.addConditionalFormattingRule(ws.newConditionalFormattingRule().whenTextEqualTo('OK').setFontColor('#15803d').setRanges([range.getRange()]).build());
        }
      }
    }
    const cs = await api<Comment[]>(`/api/workbook/comments?scenario=${SCENARIO}`).catch(() => []);
    for (const c of cs) {
      const [home, key, month] = c.cell.split('|');
      const sid = home.toLowerCase(); const i = model.rowsBySheet.get(sid)?.findIndex((r) => r.key === key) ?? -1; const col = COL.firstAct + MONTHS.indexOf(month);
      if (i < 0 || col < COL.firstAct) continue;
      const text = `${c.author} (${c.author_role}): ${c.body}`;
      const builder = univerAPI.newTheadComment().setContent(univerAPI.newRichText().insertText(text)).setPersonId(c.author).setDateTime(new Date(c.created_at));
      try { await fwb.getSheetBySheetId(sid).getRange(i, col).addCommentAsync(builder); } catch { /* comments are optional */ }
    }
  }

  // Versions tab: stored versions come from the governed model; the live column is formulas
  function fillVersions(fwb: any) {
    const ws = fwb.getSheetBySheetId('versions'); if (!ws) return;
    const st = stateRef.current;
    const fy = boot.months.filter((m) => m.fyYear === 2027).map((m) => m.month);
    const others = st.scenarios.filter((s) => !['BASE', SCENARIO].includes(s.scenario_id));
    const cols: { name: string; vals: number[] }[] = [];
    const measures = (sid: string) => {
      const r = runScenario(boot, st, sid); const rows = r.all.filter((x) => fy.includes(x.month));
      const sum = (f: (x: any) => number) => rows.reduce((a, x) => a + f(x), 0);
      const jun = r.all.filter((x) => x.month === '2027-06-01');
      return [sum((x) => x.revenue), sum((x) => x.exp_agency), sum((x) => x.ebitda), sum((x) => x.npbt), jun.reduce((a, x) => a + x.cash, 0), Math.min(...r.liquidity.filter((l) => l.month <= '2027-06-01').map((l) => l.headroom))];
    };
    const bud = (accts: string[]) => boot.budgetGl.filter((b) => accts.includes(b.account_id) && fy.includes(b.month)).reduce((a, b) => a + b.amount, 0);
    const revB = bud(['REV_ANACC', 'REV_BDF', 'REV_DAP', 'REV_ADDL', 'REV_OTHER']), costB = bud(['EXP_CARE_WAGES', 'EXP_AGENCY', 'EXP_CATERING', 'EXP_PROPERTY', 'EXP_ADMIN']);
    const budgetCol = [revB, bud(['EXP_AGENCY']), revB - costB, revB - costB - bud(['DEP', 'INT']), NaN, NaN];
    cols.push({ name: 'Budget', vals: budgetCol }, { name: 'October forecast', vals: measures('BASE') });
    const nm = (k: number) => cols[k];
    const put = (c: number, name: string, vals: number[]) => {
      ws.getRange(3, c).setValue(name);
      vals.forEach((v, i) => { const cell = ws.getRange(4 + i, c); if (Number.isFinite(v)) cell.setValue(Math.round(v)); else cell.setValue('–'); cell.setNumberFormat?.('#,##0'); });
    };
    put(1, nm(0).name, nm(0).vals); put(2, nm(1).name, nm(1).vals);
    others.slice(0, 6).forEach((s, j) => put(4 + j, s.scenario_name, measures(s.scenario_id)));
  }

  // ---------------------------------------------------------------- editing
  function lockReason(sheetId: string, row: number, col: number): string | null {
    if (sheetId === 'versions') return 'Versions are calculated. Change the plan in a home tab, or ask for a new scenario.';
    const spec = specAt(sheetId, row);
    if (!spec) return null; // your own rows and blank cells are yours to edit
    if (['title', 'subtitle', 'header', 'status', 'section'].includes(spec.kind)) return 'Headings are fixed so the model stays readable.';
    if (sheetId === 'consolidated') return 'Consolidated adds up the home tabs. Change a home, and it flows here.';
    if (col === COL.fy || col === COL.budget || col === COL.var) return col === COL.budget ? 'Budget is the approved FY27 budget (locked).' : 'Totals and variances are formulas.';
    if (spec.kind === 'scalar') return spec.name === 'Beds' ? 'Bed numbers come from the residence register.' : 'Settings come from the governed guardrail table.';
    const m = monthOf(col);
    if (m && ACT.includes(m)) return LOCK_ACTUAL;
    if (spec.kind === 'input') return null;
    if (spec.key === 'roster') return 'Operational data: rostered hours from the roster system.';
    if (spec.key === 'days') return 'Calendar days.';
    const ws = apiRef.current!.fwb.getSheetBySheetId(sheetId);
    const f = ws.getRange(row, col).getFormula() || ws.getRange(row, COL.firstFc).getFormula();
    return `This is a formula${f ? `: ${f}` : ''}. Change its drivers (blue), or add your own line.`;
  }

  async function onEdited(sheetId: string, row: number, col: number) {
    const spec = specAt(sheetId, row); const home = homeOf(sheetId); const m = monthOf(col);
    const ws = apiRef.current!.fwb.getSheetBySheetId(sheetId);
    const cell = ws.getRange(row, col);
    if (spec?.kind === 'input' && spec.driver && home && m && FC.includes(m)) {
      const v = Number(cell.getRawValue());
      if (!Number.isFinite(v)) return;
      await saveDrivers(SCENARIO, [{ scenario_id: SCENARIO, residence_id: home, month: m, driver_id: spec.driver, value: v }]);
      flash(`Saved: ${spec.label}, ${monLabel(m)} = ${v}. Recalculated through to cash.`, 'good');
    } else {
      void api('/api/workbook/audit', { json: { scenario: SCENARIO, sheet: ws.getSheetName(), cell: `${colLetter(col)}${row + 1}`, label: String(ws.getRange(row, 0).getValue() ?? ''), old_value: null, new_value: String(cell.getFormula() || cell.getValue()), kind: 'sheet' } });
    }
    setTick((t) => t + 1);
  }

  // ---------------------------------------------------------------- model check: the sheet vs the governed model
  const check = useMemo(() => {
    const a = apiRef.current; if (!a || !ready) return null;
    const run = runScenario(boot, state, SCENARIO);
    let worst = 0, sheetTotal = 0, modelTotal = 0;
    for (const h of model.homes) {
      const sid = h.toLowerCase(); const r = rowOf(sid, 'ebitda'); if (r < 0) continue;
      const ws = a.fwb.getSheetBySheetId(sid);
      FC.forEach((m, j) => {
        const sv = cellNum(ws.getRange(r, COL.firstFc + j)); const mv = run.horizon.find((x) => x.month === m && x.residence_id === h)!.ebitda;
        sheetTotal += sv; modelTotal += mv; worst = Math.max(worst, Math.abs(sv - mv));
      });
    }
    return { matches: worst < 1, diff: sheetTotal - modelTotal, worst };
  }, [tick, state, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- tracked suggestions (from the agent)
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const suggRef = useRef(suggestions); suggRef.current = suggestions;
  // Inputs the sheet is currently previewing (pending suggestions shown in purple).
  const pendingInputs = useCallback((): DriverInput[] => suggRef.current.filter((s) => s.status === 'pending' && s.previewed !== false)
    .flatMap((s) => s.cells.map((c) => ({ scenario_id: SCENARIO, residence_id: c.home, month: c.month, driver_id: c.driver, value: c.next }))), []);
  const cellKey = (c: { sheetId: string; row: number; col: number }) => `${c.sheetId}|${c.row}|${c.col}`;
  const overlaps = (a: Suggestion, b: Suggestion) => { const ks = new Set(a.cells.map(cellKey)); return b.cells.some((c) => ks.has(cellKey(c))); };
  const setSugg = (next: Suggestion[]) => { suggRef.current = next; setSuggestions(next); };

  function targetCells(changes: Change[]) {
    const fwb = apiRef.current!.fwb; const out: Suggestion['cells'] = [];
    // a cell already showing a pending suggestion is measured from its saved value, so alternatives don't stack
    const saved = new Map<string, number>();
    for (const s of suggRef.current) if (s.status === 'pending' && s.previewed !== false) for (const c of s.cells) saved.set(cellKey(c), c.old);
    for (const ch of changes) {
      const isGroup = ['admin_fixed_pm', 'loan_repay_pm', 'interest_rate_pct'].includes(ch.driver);
      const homes = isGroup ? ['ALL'] : (ch.homes ?? ['ALL']).map((h) => h.toUpperCase()).includes('ALL') ? model.homes : ch.homes.map((h) => h.toUpperCase());
      for (const h of homes) {
        const sid = h === 'ALL' ? 'assumptions' : h.toLowerCase();
        const key = model.rowsBySheet.get(sid)?.find((r) => r.driver === ch.driver)?.key; if (!key) throw new Error(`No ${ch.driver} row on ${sid}`);
        const row = rowOf(sid, key); if (row < 0) continue;
        FC.forEach((m, j) => {
          if (m < String(ch.from ?? FC[0]).slice(0, 10) || m > String(ch.to ?? FC.at(-1)).slice(0, 10)) return;
          const col = COL.firstFc + j;
          const old = saved.get(cellKey({ sheetId: sid, row, col })) ?? cellNum(fwb.getSheetBySheetId(sid).getRange(row, col));
          const next = ch.op === 'set' ? ch.value : ch.op === 'add' ? old + ch.value : old * ch.value;
          out.push({ sheetId: sid, row, col, old, next: Math.round(next * 10000) / 10000, home: h, driver: ch.driver, month: m });
        });
      }
    }
    return out;
  }
  const paint = (c: Suggestion['cells'][number], on: boolean) => { const r = apiRef.current!.fwb.getSheetBySheetId(c.sheetId).getRange(c.row, c.col); r.setBackground(on ? '#ede9fe' : null); r.setFontColor(on ? '#6d28d9' : '#1d4ed8'); };
  const showCells = (s: Suggestion, on: boolean) => { const fwb = apiRef.current!.fwb; for (const c of on ? s.cells : [...s.cells].reverse()) { fwb.getSheetBySheetId(c.sheetId).getRange(c.row, c.col).setValue(on ? c.next : c.old); paint(c, on); } };

  async function propose(title: string, rationale: string, changes: Change[], apply: boolean): Promise<Suggestion> {
    const fwb = apiRef.current!.fwb; const cells = targetCells(changes);
    if (!cells.length) throw new Error('Those changes touch no forecast input cells (check the months and driver).');
    const env = envRef.current!;
    const draft = { cells } as Suggestion;
    // overlapping pending suggestions are alternatives: the new one takes over the preview
    const rivals = suggRef.current.filter((x) => x.status === 'pending' && x.previewed !== false && overlaps(x, draft));
    for (const r of rivals) showCells(r, false);
    setSugg(suggRef.current.map((x) => (rivals.includes(x) ? { ...x, previewed: false } : x)));
    const before = runScenario(boot, withOverrides(stateRef.current, pendingInputs()), SCENARIO);
    const inputs = cells.map((c) => ({ scenario_id: SCENARIO, residence_id: c.home, month: c.month, driver_id: c.driver, value: c.next }));
    const after = runScenario(boot, withOverrides(stateRef.current, [...pendingInputs(), ...inputs]), SCENARIO);
    const s: Suggestion = { id: `s${Date.now().toString(36).slice(-5)}`, title, rationale, status: 'pending', previewed: true, cells, effect: effect(env, before, after), alternativeTo: rivals.map((r) => r.id) };
    holdSave.current = true;
    toWorkbook();
    showCells(s, true);
    fwb.setActiveSheet(fwb.getSheetBySheetId(cells[0].sheetId));
    fwb.getSheetBySheetId(cells[0].sheetId).getRange(cells[0].row, cells[0].col, 1, Math.max(1, cells.filter((c) => c.sheetId === cells[0].sheetId && c.row === cells[0].row).length)).activate();
    setSugg([...suggRef.current, s]);
    setTick((t) => t + 1);
    if (apply) { await accept(s.id); return { ...s, status: 'accepted' }; }
    return s;
  }
  function preview(id: string) {
    const s = suggRef.current.find((x) => x.id === id); if (!s || s.status !== 'pending' || s.previewed !== false) return;
    const rivals = suggRef.current.filter((x) => x.id !== id && x.status === 'pending' && x.previewed !== false && overlaps(x, s));
    for (const r of rivals) showCells(r, false);
    showCells(s, true);
    setSugg(suggRef.current.map((x) => (x.id === id ? { ...x, previewed: true } : rivals.includes(x) ? { ...x, previewed: false } : x)));
    setTick((t) => t + 1);
  }
  async function accept(id: string) {
    preview(id);
    const s = suggRef.current.find((x) => x.id === id); if (!s || s.status !== 'pending') return;
    for (const c of s.cells) paint(c, false);
    // accepting one alternative retires the others
    setSugg(suggRef.current.map((x) => (x.id === id ? { ...x, status: 'accepted' as const } : x.status === 'pending' && overlaps(x, s) ? { ...x, status: 'rejected' as const, previewed: false, note: 'Replaced by the accepted alternative' } : x)));
    await saveDrivers(SCENARIO, s.cells.map((c) => ({ scenario_id: SCENARIO, residence_id: c.home, month: c.month, driver_id: c.driver, value: c.next })));
    releaseSave();
    flash(`Accepted: ${s.title}. Saved to the November reforecast.`, 'good'); setTick((t) => t + 1);
  }
  function reject(id: string) {
    const s = suggRef.current.find((x) => x.id === id); if (!s || s.status !== 'pending') return;
    if (s.previewed !== false) showCells(s, false);
    setSugg(suggRef.current.map((x) => (x.id === id ? { ...x, status: 'rejected' as const, previewed: false } : x)));
    releaseSave(); setTick((t) => t + 1);
  }
  function showSuggestion(id: string) {
    preview(id);
    const s = suggRef.current.find((x) => x.id === id); if (!s?.cells[0]) return;
    const c = s.cells[0]; const n = s.cells.filter((x) => x.sheetId === c.sheetId && x.row === c.row).length;
    select(c.sheetId, `${colLetter(c.col)}${c.row + 1}:${colLetter(c.col + n - 1)}${c.row + 1}`);
  }
  // while suggestions are pending the sheet shows unsaved values: don't snapshot them
  function releaseSave() { if (!suggRef.current.some((x) => x.status === 'pending')) { holdSave.current = false; saveSnapshot(); } }

  async function makeScenario(name: string, changes: Change[], description?: string) {
    const sid = await createScenario(name, SCENARIO, description ?? `Created from the workbook: ${name}`);
    const base = runScenario(boot, stateRef.current, sid);
    await saveDrivers(sid, changesToInputs(envRef.current!, changes, base, sid));
    await refreshState();
    await new Promise((r) => setTimeout(r, 250));
    const fwb = apiRef.current!.fwb;
    fillVersions(fwb); toWorkbook(); fwb.setActiveSheet(fwb.getSheetBySheetId('versions')); setTick((t) => t + 1);
    flash(`Created version "${name}". It's on the Versions tab, next to Budget and this forecast.`, 'good');
    return sid;
  }

  function addRow(r: { home: string; label: string; formula: string; section: string; from: string }) {
    const fwb = apiRef.current!.fwb; const sid = r.home.toLowerCase(); const ws = fwb.getSheetBySheetId(sid); if (!ws) return null;
    const totalKey = r.section === 'revenue' ? 'rev' : 'cost';
    const total = rowOf(sid, totalKey); if (total < 0) return null;
    ws.insertRowBefore(total);
    const at = total; const totalRow = total + 1;
    const from = String(r.from ?? FC[0]).slice(0, 10);
    const [y, mo] = from.split('-').map(Number);
    const body = String(r.formula).replace(/^=/, '');
    const f = from > FC[0] ? `=IF(Month>=DATE(${y},${mo},1),${body},0)` : `=${body}`;
    ws.getRange(at, 0).setValue(r.label); ws.getRange(at, 1).setValue('A$/month');
    ws.getRange(at, 0, 1, COL.var + 1).setBackground('#f0fdf4');
    ws.getRange(at, COL.firstFc).setFormula(f);
    ws.getRange(at, COL.fy).setFormula(`=SUM(${colLetter(COL.firstAct)}${at + 1}:${colLetter(COL.lastFc)}${at + 1})`);
    let start = at; while (start > 0) { const s = specAt(sid, start - 1); if (s && ['section', 'total'].includes(s.kind)) break; start--; }
    FC.forEach((_m, j) => ws.getRange(totalRow, COL.firstFc + j).setFormula(`=SUM(${colLetter(COL.firstFc + j)}${start + 1}:${colLetter(COL.firstFc + j)}${at + 1})`));
    toWorkbook(); fwb.setActiveSheet(ws); ws.getRange(at, COL.firstFc).activate();
    const item = { sheetId: sid, label: r.label, home: r.home.toUpperCase(), account: r.section === 'revenue' ? 'REV_OTHER' : 'EXP_CARE_WAGES', values: {} };
    sheetOnlyRef.current = [...sheetOnlyRef.current, item]; setSheetOnly(sheetOnlyRef.current);
    flash(`Added "${r.label}" to ${ws.getSheetName()}. It flows into EBITDA, Consolidated and cash.`, 'good');
    setTick((t) => t + 1);
    return { sheetId: sid, row: at, formula: f };
  }

  async function publishSheetOnly() {
    // turn sheet-only lines into governed line adjustments so Genie, the pack and the SQL model see them
    const fwb = apiRef.current!.fwb; let n = 0;
    for (const s of sheetOnlyRef.current) {
      const ws = fwb.getSheetBySheetId(s.sheetId); let row = -1;
      for (let r = 0, m = ws.getMaxRows(); r < m; r++) if (String(ws.getRange(r, 0).getValue() ?? '') === s.label) { row = r; break; }
      if (row < 0) continue;
      const lines = FC.map((m, j) => ({ scenario_id: SCENARIO, residence_id: s.home, month: m, account_id: s.account as never, amount: Math.round(cellNum(ws.getRange(row, COL.firstFc + j)) || 0), note: s.label }));
      await api('/api/inputs', { json: { scenario_id: SCENARIO, drivers: [], lines } }); n++;
    }
    await refreshState();
    if (n) flash('Published to the governed model. Genie, the pack and the SQL views now include it.', 'good');
    sheetOnlyRef.current = []; setSheetOnly([]);
    return n;
  }

  async function addComment(sheetId: string, row: number, col: number, body: string) {
    const a = apiRef.current!; const ws = a.fwb.getSheetBySheetId(sheetId);
    const i = inspectCell(envRef.current!, sheetId, row, col);
    const cell = i?.key && i.home ? commentKey(i) : `${sheetId}|${colLetter(col)}${row + 1}`;
    const saved = await api<{ comment_id: string; created_at: string }>('/api/workbook/comments', { json: { scenario: SCENARIO, sheet: sheetId, cell, row_key: i?.key ?? null, body, author: 'Assistant', author_role: 'AI' } });
    try { await ws.getRange(row, col).addCommentAsync(a.univerAPI.newTheadComment().setContent(a.univerAPI.newRichText().insertText(`Assistant (AI): ${body}`)).setPersonId('Assistant').setDateTime(new Date())); } catch { /* the Lakebase copy is the record */ }
    setComments((cs) => [...cs, { comment_id: saved.comment_id, sheet: sheetId, cell, row_key: i?.key ?? '', author: 'Assistant', author_role: 'AI', body, created_at: saved.created_at }]);
    toWorkbook(); a.fwb.setActiveSheet(ws); ws.getRange(row, col).activate();
  }

  function select(sheetId: string, range: string) {
    const fwb = apiRef.current?.fwb; const ws = fwb?.getSheetBySheetId(sheetId); if (!ws) return;
    toWorkbook();
    fwb.setActiveSheet(ws);
    try { ws.getRange(String(range).toUpperCase()).activate(); } catch { /* bad range: the tab is still shown */ }
  }
  const onCellLink = useCallback((r: string) => {
    const m = r.match(/^'?([^'!]+)'?!([A-Z]+\d+(?::[A-Z]+\d+)?)$/i); if (!m || !envRef.current) return;
    try { select(resolveSheet(envRef.current, m[1]), m[2]); } catch { /* unknown tab */ }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------- the agent's view of the workbook
  const sheetOnlyRef = useRef(sheetOnly); sheetOnlyRef.current = sheetOnly;
  const commentsRef = useRef(comments); commentsRef.current = comments;
  const auditRef = useRef(audit); auditRef.current = audit;
  const envRef = useRef<WbEnv | null>(null);
  const env = useMemo<WbEnv | null>(() => {
    if (!ready || !apiRef.current) return null;
    const e: WbEnv = {
      fwb: apiRef.current.fwb, model, boot, scenario: SCENARIO,
      state: () => stateRef.current, pending: pendingInputs, specAt, rowOf,
      comments: () => commentsRef.current, audit: () => auditRef.current, sheetOnly: () => sheetOnlyRef.current,
      propose, addRow, makeScenario, addComment, publish: publishSheetOnly, select,
      recalc: async () => { await apiRef.current!.univerAPI.getFormula().onCalculationResultApplied?.(4000)?.catch?.(() => {}); await new Promise((r) => setTimeout(r, 150)); },
    };
    return e;
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps
  envRef.current = env;
  const inspect = useMemo(() => (env && sel ? inspectCell(env, sel.sheetId, sel.row, sel.col) : null), [env, sel, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  // audit for the cell details
  useEffect(() => { void api<Audit[]>(`/api/audit?scenario=${SCENARIO}`).then(setAudit).catch(() => {}); }, [state, tick]);
  const pending = suggestions.filter((s) => s.status === 'pending').length;

  return (
    <div className="absolute inset-0 flex flex-col bg-background">
      <div className="flex items-center gap-4 border-b border-border bg-card px-5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold">FY27 Forecast</div>
          <div className="text-[11.5px] text-muted-foreground">Version: November reforecast · Draft · Oct actuals loaded 5 Nov 2026</div>
        </div>
        <div className="flex shrink-0 items-center gap-3 text-xs">
          {pending ? <span className="flex items-center gap-1.5 text-[#6d28d9]"><span className="size-2.5 rounded-sm bg-[#ede9fe] ring-1 ring-[#6d28d9]" /> {pending} suggestion{pending > 1 ? 's' : ''} to review</span> : check && (check.matches
            ? <span className="flex items-center gap-1.5 text-success" title="Every forecast EBITDA cell equals the governed SQL model"><Check className="size-3.5" /> Matches the governed model</span>
            : <span className="flex items-center gap-1.5 text-foreground"><CircleAlert className="size-3.5 text-warning" /> Sheet-only lines: {money(check.diff, { sign: true })}
              {sheetOnly.length > 0 && <button onClick={() => void publishSheetOnly()} className="rounded border border-input px-1.5 py-0.5 font-medium hover:bg-accent">Publish</button>}</span>)}
          <span className="text-muted-foreground">{saving === 'saving' ? 'Saving…' : saving === 'saved' ? 'Saved' : ''}</span>
        </div>
      </div>

      {toast && (
        <div className="flex items-center gap-3 border-b border-border bg-card px-5 py-2 text-[13px]">
          <span className={cn(toast.tone === 'good' ? 'text-success' : toast.tone === 'bad' ? 'text-destructive' : 'text-muted-foreground')}>{toast.text}</span>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div ref={host} className="relative min-w-0 flex-1">
          {!ready && <div className="absolute inset-0 z-10 flex items-center justify-center bg-background text-sm text-muted-foreground"><Loader2 className="mr-2 size-4 animate-spin" /> Opening the workbook…</div>}
        </div>
        {slot && createPortal(
          <AgentPane env={env} scenario={SCENARIO} inspect={location.pathname === '/' ? inspect : null} activeSheet={sel?.sheetName ?? null} page={location.pathname}
            suggestions={suggestions} onAccept={(id) => void accept(id)} onReject={reject} onShow={showSuggestion}
            comments={comments} onCellLink={onCellLink} />, slot)}
      </div>
    </div>
  );
}
