// Pack commentary agent: drafts the CFO commentary from computed facts only.
// Every sentence cites the fact ids it uses; any number not among the facts is rejected.
import { asOfMonth, budgetTotals, ebitdaBridge, kpis, periodMonths, shiftYear, sumRows, type Mode } from '../../shared/engine/analysis';
import { money, monthLong, pct, pts } from '../../shared/engine/format';
import { runScenario, type Bootstrap, type PlanState } from '../../shared/engine/model';
import { llmJson, unverifiedNumbers } from '../lib/llm';
import { db } from '../lib/store';

export interface Fact { id: string; label: string; value: string }
export interface Commentary { headline: string; sentences: { text: string; facts: string[] }[]; facts: Fact[]; source: 'ai' | 'fallback' | 'edited'; generated_at: string; dropped?: string[] }

export function packFacts(boot: Bootstrap, state: PlanState, scope: string, mode: Mode) {
  const run = runScenario(boot, state, 'BASE');
  const asOf = asOfMonth(boot);
  const months = periodMonths(boot, asOf, mode);
  const homes = scope === 'ALL' ? null : [scope];
  const a = sumRows(run.all, months, homes), b = budgetTotals(boot, months, homes);
  const py = sumRows(run.all, months.map((m) => shiftYear(m, -1)), homes);
  const ka = kpis(a), kpy = kpis(py);
  const br = ebitdaBridge(boot, run, months, homes, 4);
  const fy = periodMonths(boot, asOf, 'FY');
  const fyA = sumRows(run.all, fy, homes), fyB = budgetTotals(boot, fy, homes);
  const period = mode === 'MONTH' ? monthLong(asOf) : mode === 'YTD' ? `FY${String(boot.months.find((m) => m.month === asOf)!.fyYear).slice(2)} YTD to ${monthLong(asOf)}` : 'full year';
  const facts: Fact[] = [
    { id: 'F1', label: `EBITDA ${period}`, value: money(a.EBITDA) },
    { id: 'F2', label: 'EBITDA budget', value: money(b.EBITDA) },
    { id: 'F3', label: 'EBITDA vs budget', value: money(a.EBITDA - b.EBITDA) },
    { id: 'F4', label: 'EBITDA vs budget %', value: pct(((a.EBITDA - b.EBITDA) / b.EBITDA) * 100) },
    { id: 'F5', label: 'Revenue vs budget', value: money(a.REVENUE - b.REVENUE) },
    { id: 'F6', label: 'Occupancy', value: pct(ka.occupancy) },
    { id: 'F7', label: 'Occupancy vs budget', value: pts(ka.occupancy - b.occupancy) },
    { id: 'F8', label: 'Labour cost % of revenue', value: pct(ka.labourPct) },
    { id: 'F9', label: 'Labour cost % vs prior year', value: pts(ka.labourPct - kpy.labourPct) },
    { id: 'F10', label: 'FY forecast EBITDA (Base plan)', value: money(fyA.EBITDA) },
    { id: 'F11', label: 'FY forecast vs budget', value: money(fyA.EBITDA - fyB.EBITDA) },
  ];
  br.steps.forEach((s, i) => {
    const cost = s.line.startsWith('EXP');
    const dir = cost ? (s.impact < 0 ? 'cost over budget by' : 'cost under budget by') : (s.impact < 0 ? 'revenue under budget by' : 'revenue over budget by');
    facts.push({ id: `B${i + 1}`, label: `${scope === 'ALL' ? `${s.homeName} ` : ''}${s.lineName}: ${dir} (${s.impact < 0 ? 'hurts' : 'helps'} EBITDA)`, value: money(Math.abs(s.impact)) });
  });
  if (scope === 'ALL') {
    for (const r of boot.residences) {
      const ah = sumRows(run.all, months, [r.id]), bh = budgetTotals(boot, months, [r.id]);
      facts.push({ id: `H_${r.id}`, label: `${r.name} EBITDA vs budget`, value: money(ah.EBITDA - bh.EBITDA) });
    }
  }
  return { facts, period, run, months, a, b };
}

export async function draftCommentary(boot: Bootstrap, state: PlanState, scope: string, mode: Mode): Promise<Commentary> {
  const { facts, period } = packFacts(boot, state, scope, mode);
  const fallback = () => ({
    headline: `EBITDA ${facts[0].value} for ${period}, ${facts[2].value} against budget.`,
    sentences: [
      { text: `The largest movement: ${facts.find((f) => f.id === 'B1')?.label.split(' (')[0]} ${facts.find((f) => f.id === 'B1')?.value}.`, facts: ['B1'] },
      { text: `Occupancy is ${facts[5].value}, ${facts[6].value} against budget.`, facts: ['F6', 'F7'] },
      { text: `On the Base plan the full year lands at ${facts[9].value}, ${facts[10].value} against budget.`, facts: ['F10', 'F11'] },
    ],
  });
  const { value, source } = await llmJson<{ headline: string; sentences: { text: string; facts: string[] }[] }>(
    `You draft the commentary for the monthly CFO pack of Ridgeline Care (5 aged-care homes).
Output: {"headline": one sentence, "sentences": [{"text": "...", "facts": ["F1", ...]}]} with 3 to 5 sentences.
Lead with what matters most for EBITDA, name the homes and lines responsible, then the outlook. Each sentence lists the fact ids it uses.`,
    `PERIOD: ${period}\nFACTS:\n${facts.map((f) => `${f.id} | ${f.label} | ${f.value}`).join('\n')}`,
    fallback,
  );
  const allowed = facts.map((f) => f.value);
  const dropped: string[] = [];
  const sentences = (value.sentences ?? []).filter((s) => {
    const bad = unverifiedNumbers(s.text, allowed);
    if (bad.length) dropped.push(`${s.text} [unverified: ${bad.join(', ')}]`);
    return bad.length === 0;
  });
  const headlineOk = unverifiedNumbers(value.headline ?? '', allowed).length === 0;
  const fb = fallback();
  return {
    headline: headlineOk && value.headline ? value.headline : fb.headline,
    sentences: sentences.length ? sentences : fb.sentences,
    facts, source, generated_at: new Date().toISOString(), dropped,
  };
}

export async function getCommentary(period: string, scope: string, mode: string): Promise<Commentary | null> {
  const r = await db()(`SELECT body, source, updated_by, updated_at FROM planner.pack_commentary WHERE period=$1 AND scope=$2 AND mode=$3`, [period, scope, mode]);
  if (!r.rows[0]) return null;
  const row = r.rows[0] as { body: Commentary; source: string; updated_by: string; updated_at: Date };
  return { ...row.body, source: row.source as Commentary['source'], edited_by: row.updated_by, edited_at: row.updated_at } as Commentary;
}

export async function putCommentary(period: string, scope: string, mode: string, body: Commentary, source: string, user: string) {
  await db()(`INSERT INTO planner.pack_commentary (period, scope, mode, body, source, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())
             ON CONFLICT (period, scope, mode) DO UPDATE SET body=EXCLUDED.body, source=EXCLUDED.source, updated_by=EXCLUDED.updated_by, updated_at=now()`,
  [period, scope, mode, JSON.stringify(body), source === 'edited' ? 'edited' : 'ai', user]);
}
