// Gate: TS engine == SQL views (v_calc_horizon) within A$1 for every scenario, month, home and column.
// Usage: npx tsx scripts/verify-engine.ts /tmp/pw_verify   (dir produced by the dump script)
import { readFileSync } from 'node:fs';
import { calcHorizon, lineAdjustments, resolveDrivers, type Bootstrap, type PlanState, type CalcRow } from '../shared/engine/model';

const dir = process.argv[2] ?? '/tmp/pw_verify';
const j = (n: string) => JSON.parse(readFileSync(`${dir}/${n}.json`, 'utf8'));
const months = j('months').map((m: Record<string, unknown>) => ({
  month: m.month, fyYear: m.fy_year, fy: m.fy, days: m.days, isActual: m.is_actual, label: m.month_label, fyMonth: m.fy_month_num,
}));
const boot = {
  months, residences: j('residences').map((r: Record<string, unknown>) => ({ id: r.residence_id, name: r.residence_name, beds: r.beds, sort: r.sort })),
  planBase: j('planBase'), state: j('state'), actual: j('actual'),
  guardrailHomes: [], guardrailParams: { fte_hours_pm: 152, capacity_slack_pct: 1.5, liquidity_floor_pct_rad: 10 },
} as unknown as Bootstrap;
const state: PlanState = {
  scenarios: j('scenario').map((s: Record<string, unknown>) => ({ ...s, status: 'Draft' })),
  driverInputs: j('inputs'), lineInputs: [],
};
const sql: (CalcRow & { scenario_id: string })[] = j('horizon');
let worst = 0, worstAt = '', n = 0;
for (const sc of state.scenarios) {
  const rows = calcHorizon(boot, resolveDrivers(boot, state, sc.scenario_id), lineAdjustments(boot, state, sc.scenario_id));
  const idx = new Map(rows.map((r) => [`${r.month}|${r.residence_id}`, r]));
  for (const s of sql.filter((x) => x.scenario_id === sc.scenario_id)) {
    const t = idx.get(`${s.month}|${s.residence_id}`);
    if (!t) throw new Error(`missing ${sc.scenario_id} ${s.month} ${s.residence_id}`);
    for (const [k, v] of Object.entries(t)) {
      if (typeof v !== 'number') continue;
      const sv = Number((s as unknown as Record<string, number>)[k]);
      const d = Math.abs(v - sv);
      n++;
      if (d > worst) { worst = d; worstAt = `${sc.scenario_id} ${s.month} ${s.residence_id} ${k}: ts=${v} sql=${sv}`; }
    }
  }
}
console.log(`compared ${n} values; max |diff| = ${worst.toFixed(6)} at ${worstAt}`);
if (worst > 1) { console.error('FAIL: engine differs from SQL by more than A$1'); process.exit(1); }
console.log('PASS');
