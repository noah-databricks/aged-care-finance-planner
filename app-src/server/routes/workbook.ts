import type { Application, Request, Response } from 'express';
import { z } from 'zod';
import { db } from '../lib/store';
import { llmJson } from '../lib/llm';

const user = (req: Request) => String(req.headers['x-forwarded-email'] ?? process.env.DEV_USER_EMAIL ?? 'local.dev@ridgeline.example');
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  try { const out = await fn(req, res); if (!res.headersSent) res.json(out === undefined ? { ok: true } : out); }
  catch (e) { console.error(`[workbook] ${req.method} ${req.path}:`, e); if (!res.headersSent) res.status(500).json({ error: (e as Error).message }); }
};

// What the "ask the sheet" box can do. The model only classifies and extracts; the app applies the change.
const ChangeSchema = z.object({
  driver: z.string(), homes: z.array(z.string()).default(['ALL']), from: z.string().default('2026-11-01'), to: z.string().default('2027-06-01'),
  op: z.enum(['set', 'add', 'mul']), value: z.number(),
});
const AskOut = z.object({
  intent: z.enum(['change', 'scenario', 'add_row', 'explain', 'unknown']),
  title: z.string().default(''),
  changes: z.array(ChangeSchema).default([]),
  scenario_name: z.string().optional(),
  row: z.object({ home: z.string(), label: z.string(), formula: z.string(), section: z.enum(['costs', 'revenue']).default('costs'), from: z.string().default('2027-01-01') }).optional(),
  reply: z.string().default(''),
});
export type AskResult = z.infer<typeof AskOut>;

const DRIVERS = `occupancy_pct (Occupancy %), anacc_rate_pd (AN-ACC A$/bed day), bdf_rate_pd (basic daily fee), dap_share_pct, dap_rate_pd, addl_services_pd,
care_minutes_prd (care minutes per resident day), wage_rate_ph (care wage A$/h), oncost_pct, agency_share_pct (agency share of care hours %), agency_premium_pct,
catering_pd, property_fixed_pm, rad_share_pct, avg_rad, resident_turnover_pct_pm, debtor_days, creditor_days, capex_pm, hired_fte (extra employed FTE),
group drivers (home 'ALL' only): admin_fixed_pm, loan_repay_pm, interest_rate_pct`;
const NAMES = 'Bed_days, Care_hours, Employed_cost, Wage_rate, Oncost, Occupancy, Beds, DaysInMonth, Agency_share, Agency_premium, FTE_hours, Extra_FTE';

function fallback(prompt: string): AskResult {
  const p = prompt.toLowerCase();
  const pct = Number((p.match(/(\d+(?:\.\d+)?)\s*%/) ?? [])[1]);
  if (/wage/.test(p) && /scenario|version/.test(p) && pct) return { intent: 'scenario', title: `Wage case ${pct}% from July`, scenario_name: `Wages +${pct}%`, changes: [{ driver: 'wage_rate_ph', homes: ['ALL'], from: '2026-11-01', to: '2027-06-01', op: 'mul', value: 1 + pct / 100 }], reply: '' };
  if (/liaison|add (a )?row|new line/.test(p)) return { intent: 'add_row', title: 'Hospital liaison nurse', row: { home: 'CRP', label: 'Hospital liaison nurse (0.6 FTE)', formula: '=0.6*FTE_hours*Employed_cost', section: 'costs', from: '2027-01-01' }, changes: [], reply: '' };
  if (/agency/.test(p) && pct) return { intent: 'change', title: `Agency share to ${pct}%`, changes: [{ driver: 'agency_share_pct', homes: [/coral/.test(p) ? 'CRP' : 'ALL'], from: '2027-01-01', to: '2027-06-01', op: 'set', value: pct }], reply: '' };
  return { intent: 'explain', title: '', changes: [], reply: '' };
}

export function registerWorkbook(app: Application) {
  app.get('/api/workbook', wrap(async (req) => {
    const scenario = String(req.query.scenario ?? 'REFORECAST');
    const r = await db()(`SELECT snapshot, names, updated_by, updated_at FROM planner.workbook WHERE workbook_id = $1`, [`fy27-${scenario}`]);
    return r.rows[0] ?? null;
  }));
  app.put('/api/workbook', wrap(async (req) => {
    const b = z.object({ scenario: z.string(), snapshot: z.any(), names: z.any() }).parse(req.body);
    await db()(`INSERT INTO planner.workbook (workbook_id, scenario_id, snapshot, names, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,now())
                ON CONFLICT (workbook_id) DO UPDATE SET snapshot=EXCLUDED.snapshot, names=EXCLUDED.names, updated_by=EXCLUDED.updated_by, updated_at=now()`,
    [`fy27-${b.scenario}`, b.scenario, JSON.stringify(b.snapshot), JSON.stringify(b.names), user(req)]);
    return { ok: true };
  }));
  app.post('/api/workbook/audit', wrap(async (req) => {
    const b = z.object({ scenario: z.string(), sheet: z.string(), cell: z.string(), label: z.string(), old_value: z.string().nullable(), new_value: z.string().nullable(), kind: z.string() }).parse(req.body);
    await db()(`INSERT INTO planner.input_audit (scenario_id, table_name, key_json, old_value, new_value, changed_by) VALUES ($1,'sheet',$2,$3,$4,$5)`,
      [b.scenario, JSON.stringify({ sheet: b.sheet, cell: b.cell, label: b.label, kind: b.kind }), b.old_value, b.new_value, user(req)]);
    return { ok: true };
  }));
  app.get('/api/workbook/comments', wrap(async (req) => {
    const r = await db()(`SELECT comment_id, sheet, cell, row_key, author, author_role, body, resolved, created_at FROM planner.cell_comment WHERE scenario_id = $1 ORDER BY created_at`, [String(req.query.scenario ?? 'REFORECAST')]);
    return r.rows;
  }));

  app.post('/api/workbook/ask', wrap(async (req) => {
    const b = z.object({ prompt: z.string().min(2).max(600), context: z.object({ sheet: z.string().optional(), home: z.string().nullable().optional(), cell: z.string().optional(), label: z.string().optional(), month: z.string().nullable().optional(), facts: z.array(z.string()).default([]) }).default({ facts: [] }) }).parse(req.body);
    const { value, source } = await llmJson<AskResult>(
      `You are the assistant inside a finance team's forecast spreadsheet for Ridgeline Care (5 aged-care homes: LGV Laurel Grove, CRP Coral Pines, KLG Kestrel Gardens, SLB Saltbush Bay, NBR Northbrook).
Forecast months run 2026-11-01 to 2027-06-01; Jul to Oct 2026 are closed actuals. Classify the request and extract parameters. Output JSON:
{"intent": "change"|"scenario"|"add_row"|"explain"|"unknown",
 "title": short label,
 "changes": [{"driver": id, "homes": ["CRP"] or ["ALL"], "from": "YYYY-MM-01", "to": "YYYY-MM-01", "op": "set"|"add"|"mul", "value": number}],
 "scenario_name": string (only for scenario),
 "row": {"home": code, "label": string, "formula": spreadsheet formula using only these names: ${NAMES}, "section": "costs"|"revenue", "from": "YYYY-MM-01"} (only for add_row),
 "reply": for explain: 2 to 4 sentences answering from FACTS only; otherwise one sentence saying what you will do}
"change" edits the current version as tracked suggestions. "scenario" creates a new version (use when the user says scenario or version).
A wage case of 4% means op mul value 1.04 on wage_rate_ph. Percent drivers are in percent points. Driver ids: ${DRIVERS}.`,
      `REQUEST: ${b.prompt}\nSELECTED CELL: ${b.context.sheet ?? ''} ${b.context.cell ?? ''} ${b.context.label ?? ''} ${b.context.month ?? ''}\nFACTS:\n${b.context.facts.join('\n')}`,
      () => fallback(b.prompt), 900);
    const parsed = AskOut.safeParse(value);
    return { ...(parsed.success ? parsed.data : fallback(b.prompt)), parsedBy: parsed.success ? source : 'fallback' };
  }));
}
