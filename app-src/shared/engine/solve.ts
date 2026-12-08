// Goal seek and the constrained planner, both on the deterministic engine.
// AI never produces plan numbers: these functions do. The LLM only turns requests into constraints and explains.
import { runScenario, withOverrides, type Bootstrap, type DriverId, type DriverInput, type PlanState, type ScenarioRun } from './model';

export interface Lever { driver: DriverId; home: string; months: string[]; mode: 'delta' | 'absolute' }

/** Driver inputs that apply lever value x on top of what the scenario currently resolves to. */
export function leverInputs(base: ScenarioRun, scenarioId: string, lever: Lever, x: number): DriverInput[] {
  return lever.months.map((m) => {
    const cur = base.resolved.get(`${m}|${lever.home}`)!.drivers[lever.driver] ?? 0;
    let v = lever.mode === 'delta' ? cur + x : x;
    if (lever.driver === 'occupancy_pct') v = Math.min(99.5, v);
    if (lever.driver.endsWith('_pct') || lever.driver === 'hired_fte') v = Math.max(0, v);
    return { scenario_id: scenarioId, residence_id: lever.home, month: m, driver_id: lever.driver, value: round(v, 4) };
  });
}
const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

export type Metric = (run: ScenarioRun) => number;
export const ebitdaFor = (months: string[], home: string | null): Metric => (run) => {
  const ms = new Set(months);
  return run.all.filter((r) => ms.has(r.month) && (!home || r.residence_id === home)).reduce((a, r) => a + r.ebitda, 0);
};

/** Bisection on one lever so that metric(run) == target. Returns null if the target is out of range. */
export function goalSeek(boot: Bootstrap, state: PlanState, scenarioId: string, lever: Lever, metric: Metric, target: number, lo: number, hi: number) {
  const base = runScenario(boot, state, scenarioId);
  const f = (x: number) => metric(runScenario(boot, withOverrides(state, leverInputs(base, scenarioId, lever, x)), scenarioId)) - target;
  let flo = f(lo), fhi = f(hi);
  if (Math.sign(flo) === Math.sign(fhi)) {
    // out of reach: report the closest the lever can get
    const best = Math.abs(flo) < Math.abs(fhi) ? lo : hi;
    return { value: best, inputs: leverInputs(base, scenarioId, lever, best), reachable: false, achieved: (Math.abs(flo) < Math.abs(fhi) ? flo : fhi) + target };
  }
  let a = lo, b = hi;
  for (let i = 0; i < 50 && b - a > 1e-6; i++) {
    const mid = (a + b) / 2, fm = f(mid);
    if (Math.sign(fm) === Math.sign(flo)) { a = mid; flo = fm; } else { b = mid; fhi = fm; }
  }
  const x = (a + b) / 2;
  return { value: x, inputs: leverInputs(base, scenarioId, lever, x), reachable: true, achieved: target };
}

// ------------------------------------------------------------------------------------------
// Planner: search lever combinations that close an EBITDA gap without breaching guardrails
// ------------------------------------------------------------------------------------------
export interface Constraints {
  maxHiredFte?: number;          // cap on extra employed FTE
  minCareHeadroom?: number;      // minutes above the total care-minute target (default 0)
  minRnHeadroom?: number;        // minutes above the RN target (default 0)
  agencyFloorPct?: number;       // agency share can't go below this
  startMonth?: string;           // first month levers apply
  keepOccupancy?: boolean;       // don't use occupancy as a lever
}
export interface PlanOption {
  id: string; label: string; levers: { driver: DriverId; home: string; value: number; from: string; mode: 'delta' | 'absolute' }[];
  inputs: DriverInput[]; ebitdaGain: number; closesPct: number; feasible: boolean;
  care: { minMinutes: number; minRn: number; target: number; rnTarget: number; breachMonths: string[] };
  liquidityMinHeadroom: number; note?: string;
}

export interface PlanProblem {
  boot: Bootstrap; state: PlanState; scenarioId: string; home: string;
  months: string[];           // horizon months the levers can touch (sorted)
  goalMonths: string[];       // months the EBITDA goal is measured over
  gap: number;                // EBITDA to recover (A$, positive)
  constraints: Constraints;
}

function evaluate(p: PlanProblem, inputs: DriverInput[], base: number) {
  const run = runScenario(p.boot, withOverrides(p.state, inputs), p.scenarioId);
  const gain = ebitdaFor(p.goalMonths, p.home)(run) - base;
  const g = p.boot.guardrailHomes.find((x) => x.residence_id === p.home)!;
  const care = run.care.filter((c) => c.residence_id === p.home && p.months.includes(c.month));
  const ch = p.constraints.minCareHeadroom ?? 0, rh = p.constraints.minRnHeadroom ?? 0;
  const breachMonths = care.filter((c) => c.minutes < c.target + ch - 1e-9 || c.rn_minutes < c.rn_target + rh - 1e-9).map((c) => c.month);
  const liq = Math.min(...run.liquidity.map((l) => l.headroom));
  return {
    gain, run, breachMonths, liq,
    care: { minMinutes: Math.min(...care.map((c) => c.minutes)), minRn: Math.min(...care.map((c) => c.rn_minutes)), target: g?.care_min_target ?? 0, rnTarget: g?.rn_min_target ?? 0, breachMonths },
  };
}

export function planOptions(p0: PlanProblem): PlanOption[] {
  // Headroom above a target can't exceed what the planned care minutes allow: cap the request and say so.
  const run0 = runScenario(p0.boot, p0.state, p0.scenarioId);
  const g0 = p0.boot.guardrailHomes.find((x) => x.residence_id === p0.home);
  let capNote: string | undefined;
  const cons = { ...p0.constraints };
  if (g0) {
    const planned = Math.min(...p0.months.map((m) => run0.resolved.get(`${m}|${p0.home}`)!.drivers.care_minutes_prd));
    const rnMax = (planned * g0.rn_share_pct) / 100 - g0.rn_min_target, careMax = planned - g0.care_min_target;
    if ((cons.minRnHeadroom ?? 0) > rnMax) { cons.minRnHeadroom = Math.max(0, rnMax - 0.05); capNote = `RN minutes can sit at most ${rnMax.toFixed(2)} above target with ${planned} planned care minutes, so the plan keeps them as high as that allows.`; }
    if ((cons.minCareHeadroom ?? 0) > careMax) { cons.minCareHeadroom = Math.max(0, careMax - 0.05); capNote = `Care minutes can sit at most ${careMax.toFixed(1)} above target with ${planned} planned, so the plan keeps them as high as that allows.`; }
  }
  const p: PlanProblem = { ...p0, constraints: cons };
  const opts = planOptionsInner(p);
  return capNote ? opts.map((o) => ({ ...o, note: [capNote, o.note].filter(Boolean).join(' ') })) : opts;
}

function planOptionsInner(p: PlanProblem): PlanOption[] {
  const c = p.constraints;
  const months = p.months.filter((m) => !c.startMonth || m >= c.startMonth);
  const baseRun = runScenario(p.boot, p.state, p.scenarioId);
  const base = ebitdaFor(p.goalMonths, p.home)(baseRun);
  const from = months[0];
  const maxFte = c.maxHiredFte ?? 20;
  const agencyNow = Math.min(...months.map((m) => baseRun.resolved.get(`${m}|${p.home}`)!.drivers.agency_share_pct));
  const agencyFloor = c.agencyFloorPct ?? 2;
  const maxCut = Math.max(0, agencyNow - agencyFloor);
  const agency = (x: number, extra: DriverInput[] = []) => [...extra, ...leverInputs(baseRun, p.scenarioId, { driver: 'agency_share_pct', home: p.home, months, mode: 'delta' }, -x)];
  const hires = (n: number) => months.map((m) => ({ scenario_id: p.scenarioId, residence_id: p.home, month: m, driver_id: 'hired_fte', value: round(n, 2) }) as DriverInput);
  const occ = (x: number) => leverInputs(baseRun, p.scenarioId, { driver: 'occupancy_pct', home: p.home, months, mode: 'delta' }, x);

  const pack = (id: string, label: string, inputs: DriverInput[], levers: PlanOption['levers'], note?: string): PlanOption => {
    const e = evaluate(p, inputs, base);
    return {
      id, label, levers, inputs, ebitdaGain: e.gain, closesPct: p.gap > 0 ? Math.min(100, (e.gain / p.gap) * 100) : 0,
      feasible: e.breachMonths.length === 0 && e.liq >= 0, care: e.care, liquidityMinHeadroom: e.liq, note,
    };
  };

  // A. Cut agency only: the deepest cut that keeps care minutes compliant (bisection on the cut).
  let lo = 0, hi = maxCut;
  if (evaluate(p, agency(hi), base).breachMonths.length > 0) {
    for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; if (evaluate(p, agency(mid), base).breachMonths.length === 0) lo = mid; else hi = mid; }
  } else lo = hi;
  let cutA = lo;
  if (evaluate(p, agency(cutA), base).gain > p.gap) {
    // only cut as far as needed to close the gap
    let x0 = 0, x1 = cutA;
    for (let i = 0; i < 25; i++) { const mid = (x0 + x1) / 2; if (evaluate(p, agency(mid), base).gain >= p.gap) x1 = mid; else x0 = mid; }
    cutA = x1;
  }
  const optA = pack('A', 'Cut agency within current staffing', agency(cutA),
    [{ driver: 'agency_share_pct', home: p.home, value: -cutA, from, mode: 'delta' }],
    cutA < maxCut - 0.05 && evaluate(p, agency(cutA), base).gain < p.gap - 1 ? 'Limited by care minutes: deeper cuts need more employed staff.' : undefined);

  // B. Recruit and cut agency: smallest FTE (0.5 steps) for which a cut exists that closes the gap within guardrails.
  let optB: PlanOption | null = null;
  for (let n = 0.5; n <= maxFte + 1e-9; n += 0.5) {
    // the deepest compliant cut with n hires
    let a = 0, b = maxCut;
    if (evaluate(p, agency(b, hires(n)), base).breachMonths.length > 0) {
      for (let i = 0; i < 25; i++) { const mid = (a + b) / 2; if (evaluate(p, agency(mid, hires(n)), base).breachMonths.length === 0) a = mid; else b = mid; }
    } else a = b;
    // the smallest cut that closes the gap, if the deepest compliant one does
    const deepest = evaluate(p, agency(a, hires(n)), base);
    if (deepest.gain >= p.gap) {
      let x0 = 0, x1 = a;
      for (let i = 0; i < 25; i++) { const mid = (x0 + x1) / 2; if (evaluate(p, agency(mid, hires(n)), base).gain >= p.gap) x1 = mid; else x0 = mid; }
      optB = pack('B', 'Recruit and cut agency', agency(x1, hires(n)),
        [{ driver: 'hired_fte', home: p.home, value: n, from, mode: 'absolute' }, { driver: 'agency_share_pct', home: p.home, value: -x1, from, mode: 'delta' }]);
      break;
    }
    if (n + 0.5 > maxFte + 1e-9) {
      optB = pack('B', 'Recruit and cut agency', agency(a, hires(n)),
        [{ driver: 'hired_fte', home: p.home, value: n, from, mode: 'absolute' }, { driver: 'agency_share_pct', home: p.home, value: -a, from, mode: 'delta' }],
        `Hiring capped at ${maxFte} FTE, so this closes only part of the gap.`);
    }
  }

  // C. Recover occupancy (hire just enough to stay compliant at the higher occupancy).
  let optC: PlanOption | null = null;
  if (!c.keepOccupancy) {
    let x0 = 0, x1 = 8;
    const withHires = (x: number) => {
      // smallest hires that keep care compliant at occupancy +x
      for (let n = 0; n <= maxFte + 1e-9; n += 0.5) {
        const inp = [...occ(x), ...hires(n)];
        if (evaluate(p, inp, base).breachMonths.length === 0) return { inp, n };
      }
      return { inp: [...occ(x), ...hires(maxFte)], n: maxFte };
    };
    if (evaluate(p, withHires(x1).inp, base).gain >= p.gap) {
      for (let i = 0; i < 25; i++) { const mid = (x0 + x1) / 2; if (evaluate(p, withHires(mid).inp, base).gain >= p.gap) x1 = mid; else x0 = mid; }
    }
    const w = withHires(x1);
    optC = pack('C', 'Win back occupancy', w.inp,
      [{ driver: 'occupancy_pct', home: p.home, value: x1, from, mode: 'delta' }, { driver: 'hired_fte', home: p.home, value: w.n, from, mode: 'absolute' }]);
  }
  // drop the recruit option when cutting agency alone already closes the gap
  const keepB = optB && !(optA.closesPct >= 99.9 && optA.feasible && optB.ebitdaGain <= optA.ebitdaGain + 1);
  return [optA, keepB ? optB : null, optC].filter((o): o is PlanOption => !!o);
}
