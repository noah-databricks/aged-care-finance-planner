// Leading indicators for one home, as the agent's `leading_indicators` tool sees them: enquiries, hospital
// referrals by source, admissions, agency shifts and expected departures, plus what the current version
// assumes for occupancy and what the recent enquiry rate would mean for it (engine, not the model).
import { money, num, pct } from '../../shared/engine/format';
import { runScenario, withOverrides, type DriverInput } from '../../shared/engine/model';
import { ebitdaFor } from '../../shared/engine/solve';
import { getBootstrap } from '../lib/bootstrap';
import { FQ, runSql, type Row } from '../lib/sql';
import { getPlanState } from '../lib/store';

const AS_OF = '2026-11-16';
const FC = ['2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01', '2027-04-01', '2027-05-01', '2027-06-01'];
const FY = ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', ...FC];
let cache: { at: number; daily: Row[]; sources: Row[] } | null = null;

async function load() {
  if (cache && Date.now() - cache.at < 10 * 60_000) return cache;
  const [daily, sources] = await Promise.all([
    runSql(`SELECT CAST(day AS STRING) AS day, residence_id, enquiries, hospital_referrals, agency_shifts, open_shifts, expected_departures_90d, admissions FROM ${FQ}.fact_leading_daily WHERE day > DATE'2026-07-01' AND day <= DATE'${AS_OF}'`),
    runSql(`SELECT CAST(week AS STRING) AS week, residence_id, source, enquiries FROM ${FQ}.fact_enquiry_source_weekly WHERE week >= DATE'2026-08-01'`),
  ]);
  cache = { at: Date.now(), daily, sources };
  return cache;
}
const before = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) - n * 864e5).toISOString().slice(0, 10);
const perWeek = (rows: Row[], col: string, from: string, to: string) => {
  const r = rows.filter((x) => String(x.day) > from && String(x.day) <= to);
  return r.length ? (r.reduce((a, x) => a + Number(x[col]), 0) / r.length) * 7 : 0;
};

export async function leadingIndicators(home: string) {
  const [{ daily, sources }, boot, state] = await Promise.all([load(), getBootstrap(), getPlanState()]);
  const res = boot.residences.find((r) => r.id === home);
  if (!res) throw new Error(`Unknown home ${home}. Use one of ${boot.residences.map((r) => r.id).join(', ')}.`);
  const rows = daily.filter((x) => x.residence_id === home);
  const e3 = perWeek(rows, 'enquiries', before(AS_OF, 21), AS_OF), e8 = perWeek(rows, 'enquiries', before(AS_OF, 77), before(AS_OF, 21));
  const a4 = perWeek(rows, 'agency_shifts', before(AS_OF, 28), AS_OF), a8 = perWeek(rows, 'agency_shifts', before(AS_OF, 84), before(AS_OF, 28));
  const adm4 = perWeek(rows, 'admissions', before(AS_OF, 28), AS_OF) / 7 * 30, adm8 = perWeek(rows, 'admissions', before(AS_OF, 84), before(AS_OF, 28)) / 7 * 30;
  const dep = Number(rows.filter((x) => String(x.day) === AS_OF)[0]?.expected_departures_90d ?? 0);
  const src = sources.filter((s) => s.residence_id === home);
  const bySource = [...new Set(src.map((s) => String(s.source)))].map((s) => {
    const recent = src.filter((x) => x.source === s && String(x.week) >= before(AS_OF, 28)).reduce((a, x) => a + Number(x.enquiries), 0) / 4;
    const prior = src.filter((x) => x.source === s && String(x.week) < before(AS_OF, 28) && String(x.week) >= before(AS_OF, 84)).reduce((a, x) => a + Number(x.enquiries), 0) / 8;
    return { source: s, recent_per_week: num(recent, 1), prior_per_week: num(prior, 1), change: prior > 0 ? (recent < prior ? `down ${pct((1 - recent / prior) * 100, 0)}` : `up ${pct((recent / prior - 1) * 100, 0)}`) : '–', _d: prior - recent };
  }).sort((a, b) => b._d - a._d).map(({ _d, ...x }) => x);

  // What the version assumes, and the occupancy path if enquiries stay at the recent rate (same method as the
  // overnight forecast watch: fewer enquiries -> fewer admissions replacing departures, building over 4 months).
  const run = runScenario(boot, state, 'REFORECAST');
  const occ = (m: string, r = run) => r.resolved.get(`${m}|${home}`)!.drivers.occupancy_pct;
  const drop = e8 > 0 ? Math.max(0, 1 - e3 / e8) : 0;
  const nov = run.resolved.get(`${FC[0]}|${home}`)!.drivers;
  const lostPerMonth = (res.beds * nov.occupancy_pct / 100) * (nov.resident_turnover_pct_pm / 100) * drop;
  const novOcc = boot.planBase.find((p) => p.month === FC[0] && p.residence_id === home)!.occupancy_pct;
  const path: DriverInput[] = FC.slice(1).map((m, i) => ({ scenario_id: 'REFORECAST', residence_id: home, month: m, driver_id: 'occupancy_pct', value: Math.round((Number(novOcc) - (Math.min(i + 1, 4) * lostPerMonth / res.beds) * 100) * 100) / 100 }));
  const alt = runScenario(boot, withOverrides(state, path), 'REFORECAST');
  const at = (m: string) => path.find((p) => p.month === m)!.value;
  const ebitdaGap = ebitdaFor(FY, home)(alt) - ebitdaFor(FY, home)(run);
  const ins = state.driverInputs.filter((d) => d.scenario_id === 'REFORECAST' && d.residence_id === home && d.driver_id === 'occupancy_pct');
  return {
    home, home_name: res.name, as_of: '16 Nov 2026', source: 'CRM enquiries, hospital referral feed, admissions register, roster system (daily)',
    enquiries_per_week: { last_3_weeks: num(e3, 1), prior_8_weeks: num(e8, 1), change: e3 < e8 ? `down ${pct((1 - e3 / (e8 || 1)) * 100, 0)}` : `up ${pct((e3 / (e8 || 1) - 1) * 100, 0)}` },
    enquiries_by_source: bySource,
    admissions_per_month: { last_4_weeks: num(adm4, 1), prior_8_weeks: num(adm8, 1) },
    expected_departures_next_90_days: dep,
    agency_shifts_per_week: { last_4_weeks: num(a4, 1), prior_8_weeks: num(a8, 1), change: a4 < a8 ? `down ${pct((1 - a4 / (a8 || 1)) * 100, 0)}` : `up ${pct((a4 / (a8 || 1) - 1) * 100, 0)}` },
    occupancy: {
      version_assumes: { 'Nov 26': pct(occ(FC[0])), 'Jan 27': pct(occ('2027-01-01')), 'Mar 27': pct(occ('2027-03-01')), 'Jun 27': pct(occ('2027-06-01')) },
      version_entered_by: ins.length ? [...new Set(ins.map((i) => i.updated_by))].join(', ') : 'October forecast (no override)',
      if_recent_enquiry_rate_continues: drop > 0.05 ? { 'Jan 27': pct(at('2027-01-01')), 'Mar 27': pct(at('2027-03-01')), 'Jun 27': pct(at('2027-06-01')), fy27_ebitda_vs_version: ebitdaGap < 0 ? `${money(-ebitdaGap)} lower than this version` : `${money(ebitdaGap)} higher than this version` } : 'Enquiries are steady; no change to the occupancy path.',
    },
  };
}
