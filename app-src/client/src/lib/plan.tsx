// Client plan state: static engine inputs + Lakebase plan state, the engine run cache,
// optimistic saves, and "track changes" for cells that moved after an edit.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { runScenario, withOverrides, type Bootstrap, type CalcRow, type DriverInput, type LineInput, type PlanState, type ScenarioRun } from '../../../shared/engine/model';

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const r = await fetch(path, {
    ...init,
    method: init?.method ?? (init?.json !== undefined ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  if (!r.ok) {
    const msg = await r.json().then((j) => j.error).catch(() => r.statusText);
    throw new Error(msg || `${r.status}`);
  }
  return r.json() as Promise<T>;
}

export type Scope = 'ALL' | string;
export type Mode = 'MONTH' | 'YTD' | 'FY';

/** Change markers: key = `${scenario}|${month}|${home}|${column}` -> delta, cleared after a few seconds. */
type Changes = Map<string, number>;

interface Ctx {
  boot: Bootstrap; state: PlanState; me: string;
  scope: Scope; setScope: (s: Scope) => void;
  mode: Mode; setMode: (m: Mode) => void;
  run: (scenarioId: string, extra?: DriverInput[]) => ScenarioRun;
  saveDrivers: (scenarioId: string, inputs: DriverInput[], label?: string) => Promise<void>;
  saveLines: (scenarioId: string, lines: LineInput[]) => Promise<void>;
  createScenario: (name: string, copyFrom: string | null, description?: string) => Promise<string>;
  setStatus: (scenarioId: string, status: 'Draft' | 'Submitted' | 'Approved') => Promise<void>;
  refreshState: () => Promise<void>;
  changes: Changes; changeAt: number;
  saving: boolean; lastSaved: string | null; saveError: string | null;
}
const PlanCtx = createContext<Ctx | null>(null);
export const usePlan = () => {
  const c = useContext(PlanCtx);
  if (!c) throw new Error('PlanProvider missing');
  return c;
};

const COLS: (keyof CalcRow)[] = ['rev_anacc', 'rev_bdf', 'rev_dap', 'rev_addl', 'rev_other', 'revenue', 'exp_care_wages', 'exp_agency', 'exp_catering', 'exp_property', 'exp_admin', 'ebitda', 'dep', 'intr', 'npbt', 'cash', 'rec', 'ppe', 'rad', 'pay', 'loan', 'equity', 'cf_operating', 'cf_rad_net', 'rad_in', 'rad_out', 'cf_net'];

function diffRuns(scenarioId: string, a: ScenarioRun, b: ScenarioRun): Changes {
  const out: Changes = new Map();
  const idx = new Map(a.horizon.map((r) => [`${r.month}|${r.residence_id}`, r]));
  for (const r of b.horizon) {
    const o = idx.get(`${r.month}|${r.residence_id}`);
    if (!o) continue;
    for (const c of COLS) {
      const d = Number(r[c]) - Number(o[c]);
      if (Math.abs(d) >= 1) out.set(`${scenarioId}|${r.month}|${r.residence_id}|${c}`, d);
    }
  }
  return out;
}

export function PlanProvider({ children }: { children: ReactNode }) {
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [state, setState] = useState<PlanState | null>(null);
  const [me, setMe] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<Scope>('ALL');
  const [mode, setMode] = useState<Mode>('YTD');
  const [changes, setChanges] = useState<Changes>(new Map());
  const [changeAt, setChangeAt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    Promise.all([api<Bootstrap>('/api/bootstrap'), api<PlanState>('/api/plan-state'), api<{ email: string }>('/api/me')])
      .then(([b, s, m]) => { setBoot(b); setState(s); setMe(m.email); })
      .catch((e) => setError((e as Error).message));
  }, []);

  // new state object => new cache generation (computed during render, so no stale frame)
  const cache = useMemo(() => ({ current: new Map<string, ScenarioRun>() }), [state]);

  const run = useCallback((scenarioId: string, extra?: DriverInput[]) => {
    if (!boot || !state) throw new Error('not ready');
    if (extra?.length) return runScenario(boot, withOverrides(state, extra), scenarioId);
    const hit = cache.current.get(scenarioId);
    if (hit) return hit;
    const r = runScenario(boot, state, scenarioId);
    cache.current.set(scenarioId, r);
    return r;
  }, [boot, state, cache]);

  const markChanges = useCallback((c: Changes) => {
    setChanges(c); setChangeAt(Date.now());
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setChanges(new Map()), 6000);
  }, []);

  const saveDrivers = useCallback(async (scenarioId: string, inputs: DriverInput[]) => {
    if (!boot || !state) return;
    const before = runScenario(boot, state, scenarioId);
    const optimistic = withOverrides(state, inputs.filter((i) => i.value !== null));
    // removals: drop matching rows
    const removals = inputs.filter((i) => i.value === null);
    const next: PlanState = removals.length ? { ...optimistic, driverInputs: optimistic.driverInputs.filter((d) => !removals.some((r) => r.scenario_id === d.scenario_id && r.residence_id === d.residence_id && (r.month ?? null) === (d.month ?? null) && r.driver_id === d.driver_id)) } : optimistic;
    setState(next);
    markChanges(diffRuns(scenarioId, before, runScenario(boot, next, scenarioId)));
    setSaving(true); setSaveError(null);
    try {
      const out = await api<{ state: PlanState }>('/api/inputs', { json: { scenario_id: scenarioId, drivers: inputs.map(({ residence_id, month, driver_id, value }) => ({ residence_id, month, driver_id, value })), lines: [] } });
      setState(out.state); setLastSaved(new Date().toISOString());
    } catch (e) { setSaveError((e as Error).message); setState(state); } finally { setSaving(false); }
  }, [boot, state, markChanges]);

  const saveLines = useCallback(async (scenarioId: string, lines: LineInput[]) => {
    if (!boot || !state) return;
    const before = runScenario(boot, state, scenarioId);
    const next = withOverrides(state, [], lines.filter((l) => l.amount !== null));
    setState(next);
    markChanges(diffRuns(scenarioId, before, runScenario(boot, next, scenarioId)));
    setSaving(true); setSaveError(null);
    try {
      const out = await api<{ state: PlanState }>('/api/inputs', { json: { scenario_id: scenarioId, drivers: [], lines: lines.map(({ residence_id, month, account_id, amount, note }) => ({ residence_id, month, account_id, amount, note: note ?? null })) } });
      setState(out.state); setLastSaved(new Date().toISOString());
    } catch (e) { setSaveError((e as Error).message); setState(state); } finally { setSaving(false); }
  }, [boot, state, markChanges]);

  const createScenario = useCallback(async (name: string, copyFrom: string | null, description?: string) => {
    const out = await api<{ scenario_id: string; state: PlanState }>('/api/scenarios', { json: { name, base: 'BASE', copy_from: copyFrom, description: description ?? null } });
    setState(out.state);
    return out.scenario_id;
  }, []);

  const setStatus = useCallback(async (scenarioId: string, status: 'Draft' | 'Submitted' | 'Approved') => {
    const out = await api<{ state: PlanState }>(`/api/scenarios/${scenarioId}/status`, { json: { status } });
    setState(out.state);
  }, []);

  const refreshState = useCallback(async () => { setState(await api<PlanState>('/api/plan-state')); }, []);

  const value = useMemo(() => boot && state ? ({ boot, state, me, scope, setScope, mode, setMode, run, saveDrivers, saveLines, createScenario, setStatus, refreshState, changes, changeAt, saving, lastSaved, saveError }) : null,
    [boot, state, me, scope, mode, run, saveDrivers, saveLines, createScenario, setStatus, refreshState, changes, changeAt, saving, lastSaved, saveError]);

  if (error) return <BootError message={error} />;
  if (!value) return <BootLoading />;
  return <PlanCtx.Provider value={value}>{children}</PlanCtx.Provider>;
}

function BootLoading() {
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
      <div className="flex items-center gap-3"><span className="size-2 animate-pulse rounded-full bg-primary" />Loading the plan…</div>
    </div>
  );
}
function BootError({ message }: { message: string }) {
  return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="max-w-md rounded-md border border-destructive/30 bg-card p-5 text-sm">
        <p className="font-medium text-destructive">The plan couldn't load</p>
        <p className="mt-1 text-muted-foreground">{message}</p>
        <p className="mt-3 text-muted-foreground">The SQL warehouse may be starting. Refresh in a minute.</p>
      </div>
    </div>
  );
}

export const homeName = (boot: Bootstrap, id: string) => (id === 'ALL' ? 'Group' : boot.residences.find((r) => r.id === id)?.name ?? id);
export const scenarioName = (state: PlanState, id: string) => state.scenarios.find((s) => s.scenario_id === id)?.scenario_name ?? id;
