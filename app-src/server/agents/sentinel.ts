// Phase 2 agents: Sentinel (finds issues in leading indicators), Planner (works out compliant options),
// re-planning from a plain-English instruction, and Execution (approval -> scenario + draft actions).
import { money, monthLong, num, pct } from '../../shared/engine/format';
import { runScenario, withOverrides, type Bootstrap, type DriverInput, type PlanState } from '../../shared/engine/model';
import { ebitdaFor, planOptions, type Constraints, type PlanOption } from '../../shared/engine/solve';
import { llmJson } from '../lib/llm';
import { FQ, runSql } from '../lib/sql';
import { createScenario, db, saveInputs, setStatus } from '../lib/store';
import { scheduleMirror } from '../lib/mirror';

const AS_OF = '2026-11-16';
const FY27_REST = ['2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01', '2027-04-01', '2027-05-01', '2027-06-01'];
const LEVER_MONTHS = FY27_REST.filter((m) => m >= '2027-01-01');

type Daily = { day: string; residence_id: string; enquiries: number; hospital_referrals: number; agency_shifts: number; open_shifts: number; expected_departures_90d: number; admissions: number };

function rate(rows: Daily[], col: keyof Daily, from: string, to: string) {
  const r = rows.filter((x) => x.day > from && x.day <= to);
  return r.length ? r.reduce((a, x) => a + Number(x[col]), 0) / r.length : 0;
}
const daysBefore = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) - n * 864e5).toISOString().slice(0, 10);

function weekly(rows: Daily[], home: string, col: keyof Daily, weeks = 16) {
  const out: { week: string; value: number }[] = [];
  for (let w = weeks - 1; w >= 0; w--) {
    const to = daysBefore(AS_OF, w * 7), from = daysBefore(to, 7);
    out.push({ week: to, value: rows.filter((x) => x.residence_id === home && x.day > from && x.day <= to).reduce((a, x) => a + Number(x[col]), 0) });
  }
  return out;
}

interface CardDraft {
  card_id: string; kind: string; severity: 'decision' | 'fyi'; residence_id: string; title: string; signal: string;
  evidence: Record<string, unknown>; impact: Record<string, unknown>; options: (PlanOption & { summary: string })[];
}

function fyDelta(boot: Bootstrap, state: PlanState, inputs: DriverInput[], home: string) {
  const base = ebitdaFor(FY27_REST, home)(runScenario(boot, state, 'BASE'));
  const run = runScenario(boot, withOverrides(state, inputs), 'BASE');
  return { delta: ebitdaFor(FY27_REST, home)(run) - base, run };
}

function optionSummary(o: PlanOption, _homeName: string) {
  const parts: string[] = [];
  for (const l of o.levers.filter((x) => Math.abs(x.value) > 1e-6)) {
    if (l.driver === 'hired_fte') parts.push(`hire ${num(l.value, 1)} FTE`);
    else if (l.driver === 'agency_share_pct') parts.push(`${l.value < 0 ? 'cut' : 'raise'} agency share by ${num(Math.abs(l.value), 1)} pts`);
    else if (l.driver === 'occupancy_pct') parts.push(`lift occupancy by ${num(l.value, 1)} pts through a referral recovery push`);
  }
  const what = parts.length ? parts.join(' and ') : 'no change';
  return `${what.charAt(0).toUpperCase()}${what.slice(1)} from ${monthLong(o.levers[0]?.from ?? LEVER_MONTHS[0])}.${o.note ? ' ' + o.note : ''}`;
}

export async function runSentinel(boot: Bootstrap, state: PlanState): Promise<{ cards: number; ms: number }> {
  const t0 = Date.now();
  const daily = (await runSql(`SELECT CAST(day AS STRING) AS day, residence_id, enquiries, hospital_referrals, agency_shifts, open_shifts, expected_departures_90d, admissions FROM ${FQ}.fact_leading_daily WHERE day > DATE'2026-07-01'`)) as unknown as Daily[];
  const sources = await runSql(`SELECT CAST(week AS STRING) AS week, residence_id, source, enquiries FROM ${FQ}.fact_enquiry_source_weekly WHERE week >= DATE'2026-08-01'`);
  const name = (h: string) => boot.residences.find((r) => r.id === h)!.name;
  const drafts: CardDraft[] = [];

  for (const r of boot.residences) {
    const h = r.id, rows = daily.filter((x) => x.residence_id === h);
    const e21 = rate(rows, 'enquiries', daysBefore(AS_OF, 21), AS_OF), e56 = rate(rows, 'enquiries', daysBefore(AS_OF, 77), daysBefore(AS_OF, 21));
    const a28 = rate(rows, 'agency_shifts', daysBefore(AS_OF, 28), AS_OF), a56 = rate(rows, 'agency_shifts', daysBefore(AS_OF, 84), daysBefore(AS_OF, 28));
    const dep = rows.filter((x) => x.day <= AS_OF).sort((a, b) => a.day.localeCompare(b.day));
    const depNow = Number(dep.at(-1)?.expected_departures_90d ?? 0);
    const depTypical = [...dep.slice(-90, -30).map((x) => Number(x.expected_departures_90d))].sort((a, b) => a - b)[Math.floor(Math.min(60, Math.max(1, dep.length - 30)) / 2)] ?? 0;

    // a) enquiry drop -> occupancy risk
    const drop = e56 > 0 ? 1 - e21 / e56 : 0;
    if (drop >= 0.2) {
      const nov = runScenario(boot, state, 'BASE').resolved.get(`2026-11-01|${h}`)!.drivers;
      const residents = (r.beds * nov.occupancy_pct) / 100;
      const lostPerMonth = residents * (nov.resident_turnover_pct_pm / 100) * drop;
      const inputs: DriverInput[] = FY27_REST.filter((m) => m >= '2026-12-01').map((m, i) => {
        const cur = runScenario(boot, state, 'BASE').resolved.get(`${m}|${h}`)!.drivers.occupancy_pct;
        return { scenario_id: 'BASE', residence_id: h, month: m, driver_id: 'occupancy_pct', value: Math.round((cur - (Math.min(i + 1, 4) * lostPerMonth / r.beds) * 100) * 100) / 100 };
      });
      const { delta } = fyDelta(boot, state, inputs, h);
      const planState = withOverrides(state, inputs);
      const options = planOptions({ boot, state: planState, scenarioId: 'BASE', home: h, months: LEVER_MONTHS, goalMonths: FY27_REST, gap: -delta, constraints: {} });
      const src = sources.filter((s) => s.residence_id === h);
      const bySource = [...new Set(src.map((s) => String(s.source)))].map((s) => {
        const recent = src.filter((x) => x.source === s && String(x.week) >= daysBefore(AS_OF, 28)).reduce((a, x) => a + Number(x.enquiries), 0) / 4;
        const prior = src.filter((x) => x.source === s && String(x.week) < daysBefore(AS_OF, 28) && String(x.week) >= daysBefore(AS_OF, 84)).reduce((a, x) => a + Number(x.enquiries), 0) / 8;
        return { source: s, recent: Math.round(recent * 10) / 10, prior: Math.round(prior * 10) / 10 };
      }).sort((a, b) => (b.prior - b.recent) - (a.prior - a.recent));
      drafts.push({
        card_id: `occ-${h}`, kind: 'occupancy', severity: 'decision', residence_id: h,
        title: `${name(h)}: enquiries down ${pct(drop * 100, 0)} in 3 weeks`, signal: '',
        evidence: { metric: 'Enquiries per week', series: weekly(daily, h, 'enquiries'), referrals: weekly(daily, h, 'hospital_referrals'), bySource, recentRate: e21 * 7, priorRate: e56 * 7 },
        impact: { ebitdaFy27: delta, occupancyBy: inputs.at(-1)!.value, occupancyNow: nov.occupancy_pct, residentsLost: Math.round(Math.min(4, inputs.length) * lostPerMonth * 10) / 10, signalInputs: inputs },
        options: options.map((o) => ({ ...o, summary: optionSummary(o, name(h)) })),
      });
    }

    // b) agency creep -> labour cost risk
    const rise = a56 > 0 ? a28 / a56 - 1 : 0;
    if (rise >= 0.25) {
      const inputs: DriverInput[] = FY27_REST.map((m) => {
        const cur = runScenario(boot, state, 'BASE').resolved.get(`${m}|${h}`)!.drivers.agency_share_pct;
        return { scenario_id: 'BASE', residence_id: h, month: m, driver_id: 'agency_share_pct', value: Math.round(cur * (1 + rise) * 100) / 100 };
      });
      const { delta } = fyDelta(boot, state, inputs, h);
      const options = planOptions({ boot, state: withOverrides(state, inputs), scenarioId: 'BASE', home: h, months: LEVER_MONTHS, goalMonths: FY27_REST, gap: -delta, constraints: { keepOccupancy: true } });
      drafts.push({
        card_id: `agency-${h}`, kind: 'agency', severity: 'decision', residence_id: h,
        title: `${name(h)}: agency shifts up ${pct(rise * 100, 0)} over 4 weeks`, signal: '',
        evidence: { metric: 'Agency shifts per week', series: weekly(daily, h, 'agency_shifts'), open: weekly(daily, h, 'open_shifts'), recentRate: a28 * 7, priorRate: a56 * 7 },
        impact: { ebitdaFy27: delta, agencyFrom: inputs[0].value / (1 + rise), agencyTo: inputs[0].value, signalInputs: inputs },
        options: options.map((o) => ({ ...o, summary: optionSummary(o, name(h)) })),
      });
    }

    // c) departure cluster -> RAD refunds (cash, FYI)
    if (depNow >= Math.max(5, depTypical * 2)) {
      const extra = depNow - depTypical;
      // departures in Feb and Mar; refunds are due within weeks, but beds take ~6 weeks to refill,
      // so occupancy dips and new RADs arrive later than the refunds go out
      const bres = runScenario(boot, state, 'BASE').resolved;
      const dip: Record<string, number> = { '2027-02-01': extra / 2, '2027-03-01': extra * 0.75, '2027-04-01': extra * 0.25 };
      const inputs: DriverInput[] = [
        ...['2027-02-01', '2027-03-01'].map((m) => {
          const d = bres.get(`${m}|${h}`)!.drivers;
          const residents = (r.beds * d.occupancy_pct) / 100;
          return { scenario_id: 'BASE', residence_id: h, month: m, driver_id: 'resident_turnover_pct_pm', value: Math.round((d.resident_turnover_pct_pm + (extra / 2 / residents) * 100) * 100) / 100 };
        }),
        ...Object.entries(dip).map(([m, n]) => ({ scenario_id: 'BASE', residence_id: h, month: m, driver_id: 'occupancy_pct', value: Math.round((bres.get(`${m}|${h}`)!.drivers.occupancy_pct - (n / r.beds) * 100) * 100) / 100 })),
      ];
      const base = runScenario(boot, state, 'BASE'), sig = runScenario(boot, withOverrides(state, inputs), 'BASE');
      const refunds = sig.horizon.filter((x) => x.residence_id === h && ['2027-02-01', '2027-03-01'].includes(x.month)).reduce((a, x) => a + x.rad_out, 0)
        - base.horizon.filter((x) => x.residence_id === h && ['2027-02-01', '2027-03-01'].includes(x.month)).reduce((a, x) => a + x.rad_out, 0);
      const win = (r: typeof base) => r.liquidity.filter((l) => l.month >= '2027-02-01' && l.month <= '2027-06-01');
      const lowS = win(sig).reduce((a, l) => (l.headroom < a.headroom ? l : a));
      const lowB = win(base).find((l) => l.month === lowS.month)!;
      const minB = lowB.headroom, minS = lowS.headroom;
      drafts.push({
        card_id: `rad-${h}`, kind: 'rad', severity: 'fyi', residence_id: h,
        title: `${name(h)}: ${num(depNow)} departures expected by March`, signal: '',
        evidence: { metric: 'Expected departures (next 90 days)', series: weekly(daily, h, 'expected_departures_90d').map((w) => ({ ...w, value: w.value / 7 })), typical: depTypical, now: depNow },
        impact: { extraDepartures: extra, extraRefunds: Math.abs(refunds), lowCashBase: lowB.cash, minHeadroomBase: minB, minHeadroomSignal: minS, lowMonth: lowS.month, lowCash: lowS.cash, floor: lowS.floor, signalInputs: inputs },
        options: [],
      });
    }
  }

  // LLM writes the words; numbers come from the drafts.
  for (const d of drafts) {
    const facts: string[] = [`title: ${d.title}`, `home: ${name(d.residence_id)}`];
    const im = d.impact as Record<string, number>;
    if (d.kind === 'occupancy') facts.push(`enquiries per week: ${num(Number(d.evidence.recentRate), 1)} now vs ${num(Number(d.evidence.priorRate), 1)} before`, `biggest source drop: ${(d.evidence.bySource as { source: string; recent: number; prior: number }[])[0]?.source}`, `occupancy ${pct(im.occupancyNow)} now, ${pct(im.occupancyBy)} by March if it continues`, `FY27 EBITDA at risk: ${money(im.ebitdaFy27)}`);
    if (d.kind === 'agency') facts.push(`agency shifts per week: ${num(Number(d.evidence.recentRate), 1)} now vs ${num(Number(d.evidence.priorRate), 1)} before`, `agency share ${pct(im.agencyFrom)} -> ${pct(im.agencyTo)} if it continues`, `FY27 EBITDA at risk: ${money(im.ebitdaFy27)}`);
    if (d.kind === 'rad') facts.push(`expected departures next 90 days: ${num(Number(d.evidence.now))} (typical ${num(Number(d.evidence.typical))})`, `extra RAD refunds Feb to Mar 2027: ${money(im.extraRefunds)}`, `group cash in ${monthLong(String(d.impact.lowMonth))}: ${money(im.lowCash)} (was ${money(im.lowCashBase)} before this signal)`, `board liquidity floor that month: ${money(im.floor)}`, `headroom above the floor: ${money(im.minHeadroomSignal)} (was ${money(im.minHeadroomBase)})`);
    const fb = () => ({ signal: facts.slice(2).join('. ') + '.' });
    const { value } = await llmJson<{ signal: string }>(
      'Write the 2-sentence "what we found" text for an agent finding in a CFO decision inbox. First sentence: the signal and its likely cause. Second: what it means for the numbers. Output {"signal": "..."}.',
      `FACTS:\n${facts.join('\n')}`, fb, 300);
    d.signal = value.signal || fb().signal;
  }

  const q = db();
  await q(`DELETE FROM planner.card_option WHERE card_id IN (SELECT card_id FROM planner.decision_card WHERE status='open')`);
  await q(`DELETE FROM planner.decision_card WHERE status='open'`);
  for (const d of drafts) {
    const exists = await q(`SELECT 1 FROM planner.decision_card WHERE card_id=$1`, [d.card_id]);
    if (exists.rows.length) continue; // already decided this cycle
    await q(`INSERT INTO planner.decision_card (card_id, created_at, kind, severity, residence_id, title, signal, evidence, impact, status) VALUES ($1, now(), $2,$3,$4,$5,$6,$7,$8,'open')`,
      [d.card_id, d.kind, d.severity, d.residence_id, d.title, d.signal, JSON.stringify(d.evidence), JSON.stringify(d.impact)]);
    for (const o of d.options) {
      await q(`INSERT INTO planner.card_option (card_id, option_id, label, summary, drivers, impact, guardrails) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [d.card_id, o.id, o.label, o.summary, JSON.stringify({ levers: o.levers, inputs: o.inputs }), JSON.stringify({ ebitdaGain: o.ebitdaGain, closesPct: o.closesPct, feasible: o.feasible, liquidityMinHeadroom: o.liquidityMinHeadroom }), JSON.stringify({ ...o.care, note: o.note ?? null })]);
    }
  }
  await seedOutcome(boot);
  return { cards: drafts.length, ms: Date.now() - t0 };
}

/** A follow-up card on a decision taken in August, measured against October actuals (real numbers from the actuals). */
async function seedOutcome(boot: Bootstrap) {
  const q = db();
  const done = await q(`SELECT 1 FROM planner.decision_card WHERE card_id='outcome-agency-NBR'`);
  if (done.rows.length) return;
  const share = (m: string, h: string) => {
    const r = boot.actual.find((x) => x.month === m && x.residence_id === h);
    return r ? (r.exp_agency / (r.exp_care_wages * (boot.actualDrivers.find((d) => d.month === m && d.residence_id === h)?.agency_premium_pct ?? 45) / 100)) * 100 : NaN;
  };
  const from = share('2026-08-01', 'NBR'), now = share('2026-10-01', 'NBR');
  const target = Math.max(0, from - 1.5);
  const delivered = from > target ? Math.max(0, Math.min(1.2, (from - now) / (from - target))) * 100 : 0;
  const summary = `In August you approved taking Northbrook agency use from ${pct(from)} to ${pct(target)} of care hours by October. October came in at ${pct(now)}, so ${pct(delivered, 0)} of the reduction was delivered.`;
  await q(`INSERT INTO planner.decision_card (card_id, created_at, kind, severity, residence_id, title, signal, evidence, impact, status, chosen_option, approved_by, approved_at)
           VALUES ('outcome-agency-NBR', now() - interval '1 day', 'outcome', 'fyi', 'NBR', $1, $2, $3, $4, 'done', 'B', 'cfo@ridgeline.example', TIMESTAMPTZ '2026-08-28 09:12:00+10')`,
  [`Northbrook agency plan: ${pct(delivered, 0)} delivered`, summary, JSON.stringify({ from, now, target }), JSON.stringify({ deliveredPct: delivered })]);
  await q(`INSERT INTO planner.card_outcome (card_id, measured_at, summary, delivered_pct) VALUES ('outcome-agency-NBR', now(), $1, $2)`, [summary, delivered]);
}

// ------------------------------------------------------------------------------------------
export async function replan(boot: Bootstrap, state: PlanState, cardId: string, optionId: string, instruction: string) {
  const q = db();
  const card = (await q(`SELECT * FROM planner.decision_card WHERE card_id=$1`, [cardId])).rows[0] as { residence_id: string; impact: { ebitdaFy27: number; signalInputs: DriverInput[] } };
  if (!card) throw new Error('card not found');
  const fallback = (): Constraints => {
    const c: Constraints = {};
    const fte = instruction.match(/(\d+(?:\.\d+)?)\s*(?:fte|staff|people|hires?)/i);
    if (fte && /no more than|max|cap|at most|up to|only/i.test(instruction)) c.maxHiredFte = Number(fte[1]);
    if (/rn|registered nurse/i.test(instruction) && /above|keep|protect|over/i.test(instruction)) c.minRnHeadroom = 0.5;
    if (/care minutes/i.test(instruction) && /above|keep|protect/i.test(instruction)) c.minCareHeadroom = 1;
    if (/occupancy/i.test(instruction) && /don'?t|not|keep|leave/i.test(instruction)) c.keepOccupancy = true;
    const mon = instruction.match(/from (jan|feb|mar|apr|may)/i);
    if (mon) c.startMonth = { jan: '2027-01-01', feb: '2027-02-01', mar: '2027-03-01', apr: '2027-04-01', may: '2027-05-01' }[mon[1].toLowerCase() as 'jan'];
    return c;
  };
  const { value: constraints, source } = await llmJson<Constraints>(
    `Turn the CFO's instruction into planner constraints. Schema (all optional):
{"maxHiredFte": number, "minCareHeadroom": minutes above the total care-minute target, "minRnHeadroom": minutes above the RN target,
 "agencyFloorPct": minimum agency share %, "startMonth": "YYYY-MM-01" between 2027-01-01 and 2027-06-01, "keepOccupancy": boolean}.
"Keep RN minutes above target" means minRnHeadroom 0.5. "Comfortably above" means 1.5. Only include what the instruction asks for.`,
    `Instruction: ${instruction}`, fallback, 300);
  const planState = withOverrides(state, card.impact.signalInputs);
  const opts = planOptions({ boot, state: planState, scenarioId: 'BASE', home: card.residence_id, months: LEVER_MONTHS, goalMonths: FY27_REST, gap: -card.impact.ebitdaFy27, constraints });
  const o = opts.find((x) => x.id === optionId) ?? opts[0];
  const nm = boot.residences.find((r) => r.id === card.residence_id)!.name;
  const revisedId = `${o.id}*`;
  const summary = optionSummary(o, nm);
  await q(`DELETE FROM planner.card_option WHERE card_id=$1 AND option_id=$2`, [cardId, revisedId]);
  await q(`INSERT INTO planner.card_option (card_id, option_id, label, summary, drivers, impact, guardrails) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [cardId, revisedId, `${o.label} (revised)`, summary, JSON.stringify({ levers: o.levers, inputs: o.inputs, instruction, constraints }), JSON.stringify({ ebitdaGain: o.ebitdaGain, closesPct: o.closesPct, feasible: o.feasible, liquidityMinHeadroom: o.liquidityMinHeadroom }), JSON.stringify({ ...o.care, note: o.note ?? null })]);
  return { optionId: revisedId, constraints, parsedBy: source, option: { ...o, id: revisedId, summary } };
}

export async function approve(boot: Bootstrap, user: string, cardId: string, optionId: string | null) {
  const q = db();
  const card = (await q(`SELECT * FROM planner.decision_card WHERE card_id=$1`, [cardId])).rows[0] as { card_id: string; kind: string; residence_id: string; title: string; impact: { signalInputs: DriverInput[] } & Record<string, number> };
  if (!card) throw new Error('card not found');
  const opt = optionId ? (await q(`SELECT * FROM planner.card_option WHERE card_id=$1 AND option_id=$2`, [cardId, optionId])).rows[0] as { label: string; summary: string; drivers: { inputs: DriverInput[] } } : null;
  const nm = boot.residences.find((r) => r.id === card.residence_id)!.name;
  const scName = card.kind === 'rad' ? `${nm} departures reforecast` : `${nm} ${card.kind === 'agency' ? 'agency' : 'recovery'} plan`;
  const sid = await createScenario(user, scName, 'BASE', null, `From the decision inbox: ${card.title}. ${opt ? `Option: ${opt.label}.` : 'Signal added to the forecast.'}`);
  const inputs = [...card.impact.signalInputs, ...(opt?.drivers.inputs ?? [])].map((i) => ({ ...i, scenario_id: sid }));
  // later inputs for the same key win (option over signal)
  const dedup = new Map(inputs.map((i) => [`${i.residence_id}|${i.month}|${i.driver_id}`, i]));
  await saveInputs(user, sid, [...dedup.values()], []);
  await setStatus(user, sid, 'Approved');
  scheduleMirror(sid);

  await q(`UPDATE planner.decision_card SET status='approved', chosen_option=$2, approved_by=$3, approved_at=now() WHERE card_id=$1`, [cardId, optionId, user]);
  void draftActions(card, opt, nm).catch((e) => console.error('[execution] drafting failed:', (e as Error).message));
  return { scenarioId: sid, scenarioName: scName };
}

const MANAGERS: Record<string, string> = { LGV: 'Helen Park', CRP: 'Daniel Okafor', KLG: 'Priya Raman', SLB: 'Tom Willis', NBR: 'Grace Nguyen' };

async function draftActions(card: { card_id: string; title: string; residence_id: string }, opt: { label: string; summary: string } | null, nm: string) {
  const q = db();
  const cardId = card.card_id;
  const manager = MANAGERS[card.residence_id] ?? 'the residence manager';
  // Execution agent: draft the follow-through (nothing is sent).
  const fb = () => ({ actions: [
    { kind: 'email', title: `Email to ${manager}, ${nm}`, body: `Hi ${manager.split(' ')[0]},\n\n${opt ? opt.summary : card.title}\n\nPlease confirm the plan for your home by Friday.\n\nFinance team` },
    ...(opt && /hire/i.test(opt.summary) ? [{ kind: 'roster', title: `Recruitment request for ${nm}`, body: opt.summary }] : []),
  ] });
  const { value } = await llmJson<{ actions: { kind: string; title: string; body: string }[] }>(
    'Draft the follow-through for an approved plan at an aged-care home: an email to the residence manager (warm, direct, 80 to 120 words) and, if the plan hires staff or caps agency, a short roster or recruitment request. Output {"actions": [{"kind": "email"|"roster"|"target", "title": "...", "body": "..."}]}.',
    `FACTS:\nhome: ${nm}\nresidence manager: ${manager} (address by first name)\nsender: Finance, Ridgeline Support Office (sign off as "Finance team")\nfinding: ${card.title}\napproved option: ${opt?.label ?? 'add to forecast'}\ndetail: ${opt?.summary ?? ''}\napproved by: the CFO`, fb, 700);
  for (const [i, a] of (value.actions ?? fb().actions).entries()) {
    await q(`INSERT INTO planner.draft_action (action_id, card_id, kind, title, body, status, created_at) VALUES ($1,$2,$3,$4,$5,'draft',now()) ON CONFLICT (action_id) DO NOTHING`, [`${cardId}-${i}-${Date.now()}`, cardId, a.kind, a.title, a.body]);
  }
}

export async function getInbox() {
  const q = db();
  const cards = (await q(`SELECT * FROM planner.decision_card ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, CASE severity WHEN 'decision' THEN 0 ELSE 1 END, created_at DESC`)).rows;
  const options = (await q(`SELECT * FROM planner.card_option ORDER BY card_id, option_id`)).rows as { card_id: string }[];
  const actions = (await q(`SELECT * FROM planner.draft_action ORDER BY created_at`)).rows as { card_id: string }[];
  return cards.map((c) => ({ ...c, options: options.filter((o) => o.card_id === (c as { card_id: string }).card_id), actions: actions.filter((a) => a.card_id === (c as { card_id: string }).card_id) }));
}

export async function dismiss(user: string, cardId: string) {
  await db()(`UPDATE planner.decision_card SET status='dismissed', approved_by=$2, approved_at=now() WHERE card_id=$1`, [cardId, user]);
}
