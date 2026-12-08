import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { Button, LineChart, Skeleton, Textarea } from '@databricks/appkit-ui/react';
import { AlertTriangle, ArrowRight, Check, CircleDot, Info, Mail, RefreshCw, Sparkles, Users } from 'lucide-react';
import { money, monthLong, num, pct } from '../../../shared/engine/format';
import { api, homeName, usePlan } from '@/lib/plan';
import { PageHeader, Panel } from '@/components/ui';
import { cn } from '@/lib/utils';
import { setPageContext } from '@/lib/pageContext';

interface Option { card_id: string; option_id: string; label: string; summary: string; drivers: { levers: { driver: string; value: number; from: string }[]; instruction?: string; constraints?: Record<string, unknown> }; impact: { ebitdaGain: number; closesPct: number; feasible: boolean; liquidityMinHeadroom: number }; guardrails: { minMinutes: number; minRn: number; target: number; rnTarget: number; breachMonths: string[]; note: string | null } }
interface Action { action_id: string; kind: string; title: string; body: string; status: string }
interface Card {
  card_id: string; kind: 'occupancy' | 'agency' | 'rad' | 'outcome'; severity: 'decision' | 'fyi'; residence_id: string; title: string; signal: string;
  evidence: { metric?: string; series?: { week: string; value: number }[]; referrals?: { week: string; value: number }[]; open?: { week: string; value: number }[]; bySource?: { source: string; recent: number; prior: number }[]; recentRate?: number; priorRate?: number; typical?: number; now?: number; from?: number; target?: number };
  impact: Record<string, number | string>; status: 'open' | 'approved' | 'dismissed' | 'done'; chosen_option: string | null; approved_by: string | null; approved_at: string | null; created_at: string;
  options: Option[]; actions: Action[];
}

const ICON = { occupancy: Users, agency: AlertTriangle, rad: Info, outcome: CircleDot };

export function InboxPage() {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = async (pick?: string) => {
    const c = await api<Card[]>('/api/inbox');
    setCards(c);
    setSel((s) => pick ?? s ?? c.find((x) => x.status === 'open')?.card_id ?? c[0]?.card_id ?? null);
    return c;
  };
  const check = async () => {
    setChecking(true); setErr(null);
    try { await api('/api/inbox/run', { json: {} }); await load(); } catch (e) { setErr((e as Error).message); } finally { setChecking(false); }
  };
  useEffect(() => { load().then((c) => { if (c.length === 0) void check(); }).catch((e) => setErr((e as Error).message)); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const groups = useMemo(() => {
    const c = cards ?? [];
    return [
      { title: 'Needs a decision', items: c.filter((x) => x.status === 'open' && x.severity === 'decision') },
      { title: 'For information', items: c.filter((x) => x.status === 'open' && x.severity === 'fyi') },
      { title: 'Decided', items: c.filter((x) => x.status !== 'open') },
    ].filter((g) => g.items.length);
  }, [cards]);
  const card = cards?.find((c) => c.card_id === sel) ?? null;
  useEffect(() => { setPageContext(`Inbox: decisions raised by the overnight forecast watch.${card ? ` Open card: "${card.title}" (${card.card_id}, ${card.status}).` : ''} Use read_inbox to see the cards and their options.`); }, [card]);
  const lastRun = cards?.filter((c) => c.kind !== 'outcome').map((c) => c.created_at).sort().at(-1);
  const openCount = cards?.filter((c) => c.status === 'open' && c.severity === 'decision').length ?? 0;

  return (
    <div className="space-y-5">
      <PageHeader title="Inbox"
        meta={<>{openCount ? `${openCount} need${openCount === 1 ? 's' : ''} a decision` : 'Nothing needs a decision'} · Forecast watch checks enquiries, referrals, rosters, agency bookings and expected departures every night{lastRun ? `. Last check ${new Date(lastRun).toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' })}` : ''}.</>}
        actions={<Button variant="outline" size="sm" className="h-8" onClick={check} disabled={checking}><RefreshCw className={cn('size-3.5', checking && 'animate-spin')} /> {checking ? 'Checking…' : 'Check now'}</Button>} />
      {err && <p className="text-sm text-destructive">{err}</p>}
      <div className="grid grid-cols-[360px_minmax(0,1fr)] gap-5">
        <div className="space-y-5">
          {!cards && <div className="space-y-2"><Skeleton className="h-16" /><Skeleton className="h-16" /><Skeleton className="h-16" /></div>}
          {cards && cards.length === 0 && !checking && <p className="text-[13px] text-muted-foreground">No findings. Run a check to look again.</p>}
          {groups.map((g) => (
            <div key={g.title}>
              <div className="mb-2 text-xs font-medium text-muted-foreground">{g.title}</div>
              <div className="overflow-hidden rounded-lg border border-border bg-card">
                {g.items.map((c) => {
                  const Icon = ICON[c.kind];
                  const atRisk = Number(c.impact.ebitdaFy27 ?? 0);
                  return (
                    <button key={c.card_id} onClick={() => setSel(c.card_id)} className={cn('flex w-full items-start gap-3 border-b border-border px-4 py-3 text-left last:border-0 hover:bg-accent', sel === c.card_id && 'bg-accent shadow-[inset_3px_0_0_var(--primary)]')}>
                      <Icon className={cn('mt-0.5 size-4 shrink-0', c.status === 'open' && c.severity === 'decision' ? 'text-destructive' : 'text-muted-foreground')} />
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium leading-snug">{c.title}</div>
                        <div className="num mt-0.5 text-xs text-muted-foreground">
                          {c.kind === 'rad' ? `Extra RAD refunds ${money(Number(c.impact.extraRefunds))}` : c.kind === 'outcome' ? 'Follow-up on an August decision' : `${money(Math.abs(atRisk))} FY27 EBITDA at risk`}
                          {c.status === 'approved' && ' · approved'}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        <div className="min-w-0">{card ? <CardDetail key={card.card_id} card={card} reload={(pick) => load(pick)} /> : cards && cards.length > 0 ? <p className="text-[13px] text-muted-foreground">Pick a finding.</p> : null}</div>
      </div>
    </div>
  );
}

const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#555';

function EvidenceChart({ card }: { card: Card }) {
  const e = card.evidence;
  if (!e.series?.length) return null;
  const prior = e.priorRate ?? e.typical;
  const data = e.series.map((p, i) => ({
    week: new Date(`${p.week}T00:00:00Z`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' }),
    [e.metric ?? 'Value']: Math.round(p.value * 10) / 10,
    ...(e.referrals ? { 'Hospital referrals': e.referrals[i]?.value ?? null } : {}),
    ...(e.open ? { 'Open shifts': e.open[i]?.value ?? null } : {}),
    ...(prior !== undefined ? { 'Prior average': Math.round((card.kind === 'rad' ? prior : prior) * 10) / 10 } : {}),
  }));
  const keys = Object.keys(data[0]).filter((x) => x !== 'week');
  return (
    <LineChart data={data} xKey="week" yKey={keys} height={200} showLegend
      colors={[cssVar('--foreground'), cssVar('--primary'), cssVar('--muted-foreground')].slice(0, keys.length)}
      options={{ grid: { left: 36, right: 8, top: 30, bottom: 22 }, legend: { top: 0, left: 0, itemWidth: 14, itemHeight: 2, textStyle: { fontSize: 11 } },
        xAxis: { type: 'category', name: '', axisLabel: { fontSize: 10, rotate: 0, interval: 3 } }, yAxis: { type: 'value', axisLabel: { fontSize: 10 } } }} />
  );
}

function CardDetail({ card, reload }: { card: Card; reload: (pick?: string) => Promise<unknown> }) {
  const { boot, refreshState } = usePlan();
  const navigate = useNavigate();
  const [choice, setChoice] = useState<string | null>(card.chosen_option ?? card.options.find((o) => o.option_id === 'B')?.option_id ?? card.options[0]?.option_id ?? null);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState<'replan' | 'approve' | null>(null);
  const [revisedNote, setRevisedNote] = useState<string | null>(null);
  const [result, setResult] = useState<{ scenarioId: string; scenarioName: string } | null>(null);
  const decided = card.status !== 'open';
  const im = card.impact;

  const replan = async () => {
    if (!choice || reply.trim().length < 3) return;
    setBusy('replan');
    try {
      const out = await api<{ optionId: string; constraints: Record<string, unknown>; parsedBy: string }>(`/api/inbox/${card.card_id}/replan`, { json: { option_id: choice, instruction: reply.trim() } });
      const c = out.constraints;
      const parts = [c.maxHiredFte !== undefined && `at most ${c.maxHiredFte} FTE`, c.minRnHeadroom !== undefined && `RN minutes at least ${c.minRnHeadroom} above target`, c.minCareHeadroom !== undefined && `care minutes at least ${c.minCareHeadroom} above target`, c.startMonth && `starting ${monthLong(String(c.startMonth))}`, c.keepOccupancy && 'occupancy unchanged', c.agencyFloorPct !== undefined && `agency at least ${c.agencyFloorPct}%`].filter(Boolean);
      setRevisedNote(`Worked out again with ${parts.length ? parts.join(', ') : 'your instruction'}.`);
      await reload(card.card_id);
      setChoice(out.optionId); setReply('');
    } finally { setBusy(null); }
  };
  const approve = async (opt: string | null) => {
    setBusy('approve');
    try {
      const out = await api<{ scenarioId: string; scenarioName: string }>(`/api/inbox/${card.card_id}/approve`, { json: { option_id: opt } });
      setResult(out); await refreshState(); await reload(card.card_id);
      // the follow-through drafts arrive a few seconds later
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const c = (await reload(card.card_id)) as Card[];
        if (c.find((x) => x.card_id === card.card_id)?.actions.length) break;
      }
    } finally { setBusy(null); }
  };

  if (card.kind === 'outcome') {
    const e = card.evidence;
    return (
      <Panel title={card.title} meta={`${homeName(boot, card.residence_id)} · measured against October actuals`}>
        <p className="text-[13px] leading-relaxed">{card.signal}</p>
        <div className="mt-4 grid grid-cols-3 gap-4 border-t border-border pt-4 text-[13px]">
          <div><div className="text-xs text-muted-foreground">August</div><div className="num text-lg font-semibold">{pct(Number(e.from))}</div></div>
          <div><div className="text-xs text-muted-foreground">Target for October</div><div className="num text-lg font-semibold">{pct(Number(e.target))}</div></div>
          <div><div className="text-xs text-muted-foreground">October actual</div><div className="num text-lg font-semibold">{pct(Number(e.now))}</div></div>
        </div>
        <p className="mt-4 text-xs text-muted-foreground">Approved by {card.approved_by} on {card.approved_at ? new Date(card.approved_at).toLocaleDateString('en-AU', { dateStyle: 'medium' }) : ''}. Agency share of care hours, from the closed ledger.</p>
      </Panel>
    );
  }

  const options = card.options.filter((o) => !o.option_id.endsWith('*') || o.option_id === choice || card.options.every((x) => x.option_id !== o.option_id.replace('*', '')));
  return (
    <div className="space-y-5">
      <Panel title={card.title} meta={<span className="flex items-center gap-1.5"><Sparkles className="size-3" /> Found by forecast watch · {homeName(boot, card.residence_id)}</span>}>
        <p className="text-[14px] leading-relaxed">{card.signal}</p>
        <div className="mt-4 grid grid-cols-[minmax(0,1fr)_240px] gap-6">
          <div><div className="mb-1 text-xs font-medium text-muted-foreground">{card.evidence.metric}, last 16 weeks</div><EvidenceChart card={card} /></div>
          <div className="space-y-3 border-l border-border pl-5 text-[13px]">
            {card.kind === 'occupancy' && <>
              <Fig label="FY27 EBITDA at risk" value={money(Math.abs(Number(im.ebitdaFy27)))} bad />
              <Fig label="Occupancy if it continues" value={`${pct(Number(im.occupancyNow))} → ${pct(Number(im.occupancyBy))}`} />
              {card.evidence.bySource && <div>
                <div className="mb-1 text-xs text-muted-foreground">Enquiries per week by source</div>
                {card.evidence.bySource.slice(0, 4).map((s) => <div key={s.source} className={cn('num flex justify-between text-xs', s.prior - s.recent > 2 && 'font-medium text-destructive')}><span>{s.source}</span><span>{num(s.prior, 1)} → {num(s.recent, 1)}</span></div>)}
              </div>}
            </>}
            {card.kind === 'agency' && <>
              <Fig label="FY27 EBITDA at risk" value={money(Math.abs(Number(im.ebitdaFy27)))} bad />
              <Fig label="Agency share if it continues" value={`${pct(Number(im.agencyFrom))} → ${pct(Number(im.agencyTo))}`} />
            </>}
            {card.kind === 'rad' && <>
              <Fig label="Extra RAD refunds, Feb to Mar" value={money(Number(im.extraRefunds))} />
              <Fig label={`Group cash, ${monthLong(String(im.lowMonth))}`} value={money(Number(im.lowCash))} sub={`was ${money(Number(im.lowCashBase))}`} />
              <Fig label="Headroom above the liquidity floor" value={`${money(Number(im.minHeadroomSignal))}`} sub={`was ${money(Number(im.minHeadroomBase))}`} />
            </>}
          </div>
        </div>
      </Panel>

      {card.kind !== 'rad' && (
        <Panel title="Options" meta="Worked out on the plan model. Every option is checked against care minutes and the liquidity floor.">
          <div className="space-y-2">
            {options.map((o) => {
              const ok = o.impact.feasible;
              return (
                <label key={o.option_id} className={cn('flex cursor-pointer items-start gap-3 rounded-md border px-3.5 py-3', choice === o.option_id ? 'border-primary bg-accent/60' : 'border-border hover:bg-accent/40', decided && 'cursor-default')}>
                  <input type="radio" className="mt-1 accent-[var(--primary)]" checked={choice === o.option_id} disabled={decided} onChange={() => setChoice(o.option_id)} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                      <span className="text-[13px] font-semibold">{o.option_id.replace('*', '')}. {o.label}</span>
                      <span className="num text-[13px]"><b>{money(o.impact.ebitdaGain, { sign: true })}</b> <span className="text-muted-foreground">· {pct(o.impact.closesPct, 0)} of the gap</span></span>
                    </div>
                    <p className="mt-1 text-[13px] leading-snug text-foreground/80">{o.summary}</p>
                    <div className={cn('mt-1.5 flex items-center gap-1.5 text-xs', ok ? 'text-success' : 'text-destructive')}>
                      {ok ? <Check className="size-3.5" /> : <AlertTriangle className="size-3.5" />}
                      {ok ? `Care minutes stay at or above target (lowest ${num(o.guardrails.minMinutes, 1)} min, RN ${num(o.guardrails.minRn, 1)})` : `Below care-minute target in ${o.guardrails.breachMonths.length} months`}
                    </div>
                    {o.drivers.instruction && <div className="mt-1 text-xs text-primary">Revised: "{o.drivers.instruction}"</div>}
                  </div>
                </label>
              );
            })}
          </div>
          {revisedNote && <p className="mt-2 text-xs text-muted-foreground">{revisedNote}</p>}
          {!decided && (
            <div className="mt-4 space-y-2 border-t border-border pt-4">
              <Textarea rows={2} value={reply} onChange={(e) => setReply(e.target.value)} placeholder={`Ask for changes, e.g. "Option B, but keep RN minutes above target and hire no more than 4 FTE"`} className="text-[13px]" />
              <div className="flex items-center justify-between gap-3">
                <Button variant="outline" size="sm" onClick={replan} disabled={!reply.trim() || busy !== null}>{busy === 'replan' ? 'Working it out…' : 'Work it out again'}</Button>
                <Button size="sm" onClick={() => approve(choice)} disabled={!choice || busy !== null}>{busy === 'approve' ? 'Approving…' : `Approve option ${choice?.replace('*', '') ?? ''}`}</Button>
              </div>
            </div>
          )}
        </Panel>
      )}
      {card.kind === 'rad' && !decided && (
        <div className="flex justify-end"><Button size="sm" onClick={() => approve(null)} disabled={busy !== null}>{busy === 'approve' ? 'Adding…' : 'Add to the cash forecast'}</Button></div>
      )}

      {(decided || result) && (
        <Panel title={<span className="flex items-center gap-1.5 text-success"><Check className="size-4" /> {card.kind === 'rad' ? 'Added to the forecast' : `Approved${card.chosen_option ? `: option ${card.chosen_option.replace('*', '')}` : ''}`}</span>}
          meta={card.approved_by ? `By ${card.approved_by}${card.approved_at ? ` · ${new Date(card.approved_at).toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' })}` : ''}` : undefined}
          action={<Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => navigate('/')}>Open the workbook <ArrowRight className="size-3.5" /></Button>}>
          <p className="text-[13px] text-muted-foreground">A new approved scenario holds the plan{result ? `: ${result.scenarioName}` : ''}. Nothing has been sent; the drafts below are ready for review.</p>
          <div className="mt-3 space-y-2">
            {card.actions.length === 0 && <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><RefreshCw className="size-3.5 animate-spin" /> Drafting the follow-through…</p>}
            {card.actions.map((a) => (
              <details key={a.action_id} className="rounded-md border border-border px-3.5 py-2.5">
                <summary className="flex cursor-pointer list-none items-center gap-2 text-[13px] font-medium"><Mail className="size-3.5 text-muted-foreground" />{a.title}<span className="ml-auto rounded bg-muted px-1.5 text-[11px] font-normal text-muted-foreground">Draft</span></summary>
                <p className="mt-2 whitespace-pre-line text-[13px] leading-relaxed text-foreground/90">{a.body}</p>
              </details>
            ))}
          </div>
        </Panel>
      )}
    </div>
  );
}

function Fig({ label, value, sub, bad }: { label: string; value: string; sub?: string; bad?: boolean }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn('num text-[15px] font-semibold', bad && 'text-destructive')}>{value}</div>
      {sub && <div className="num text-xs text-muted-foreground">{sub}</div>}
    </div>
  );
}
