import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { Button, Skeleton, Textarea, Tooltip, TooltipContent, TooltipTrigger } from '@databricks/appkit-ui/react';
import { ArrowRight, PencilLine, RotateCcw } from 'lucide-react';
import { asOfMonth, budgetTotals, ebitdaBridge, kpis, periodMonths, shiftYear, sumRows } from '../../../shared/engine/analysis';
import { money, monthLong, pct, pts } from '../../../shared/engine/format';
import { api, homeName, usePlan, type Mode } from '@/lib/plan';
import { PageHeader, Panel, Segmented, Stat, Var } from '@/components/ui';
import { cn } from '@/lib/utils';
import { setPageContext } from '@/lib/pageContext';

interface Fact { id: string; label: string; value: string }
interface Commentary { headline: string; sentences: { text: string; facts: string[] }[]; facts: Fact[]; source: string; generated_at?: string; edited_by?: string; edited_at?: string }

const V = ({ bad, children }: { bad: boolean; children: React.ReactNode }) => <span className={bad ? 'text-destructive' : ''}>{children}</span>;

const MODE_LABEL: Record<Mode, string> = { MONTH: 'Month', YTD: 'Year to date', FY: 'Full year' };

export function PackPage() {
  const { boot, scope, mode, setMode, run } = usePlan();
  const navigate = useNavigate();
  const asOf = asOfMonth(boot);
  const homes = scope === 'ALL' ? null : [scope];
  const data = useMemo(() => {
    const r = run('BASE');
    const months = periodMonths(boot, asOf, mode);
    const a = sumRows(r.all, months, homes), b = budgetTotals(boot, months, homes);
    const py = sumRows(r.all, months.map((m) => shiftYear(m, -1)), homes);
    const bridge = ebitdaBridge(boot, r, months, homes, 6);
    const byHome = boot.residences.map((h) => {
      const ah = sumRows(r.all, months, [h.id]), bh = budgetTotals(boot, months, [h.id]);
      return { id: h.id, name: h.name, beds: h.beds, k: kpis(ah), budget: bh.EBITDA, varEbitda: ah.EBITDA - bh.EBITDA };
    });
    return { a, b, py, ka: kpis(a), kpy: kpis(py), bridge, byHome, months };
  }, [boot, run, asOf, mode, scope]);

  const fyFy = boot.months.find((m) => m.month === asOf)!.fy;
  const periodText = mode === 'MONTH' ? monthLong(asOf) : mode === 'YTD' ? `${fyFy} to ${monthLong(asOf)}` : `${fyFy} (actuals to ${monthLong(asOf).split(' ')[0]}, Base plan after)`;
  const { a, b, ka, kpy } = data;
  useEffect(() => { setPageContext(`Pack: the ${monthLong(asOf)} CFO pack, ${MODE_LABEL[mode]} (${periodText}), ${homeName(boot, scope)}. Use read_pack to see its figures and commentary.`); }, [asOf, mode, scope, periodText, boot]);
  const varE = a.EBITDA - b.EBITDA;

  return (
    <div className="space-y-5">
      <PageHeader
        title={`${monthLong(asOf)} pack`}
        meta={<>{homeName(boot, scope)} · {periodText} · General ledger closed 5 Nov 2026</>}
        actions={<Segmented value={mode} onChange={setMode} options={(['MONTH', 'YTD', 'FY'] as Mode[]).map((m) => ({ value: m, label: MODE_LABEL[m] }))} />}
      />

      <Panel bodyClassName="grid grid-cols-4 divide-x divide-border p-0">
        {[
          { label: 'Revenue', value: money(a.REVENUE), sub: <><V bad={a.REVENUE < b.REVENUE * 0.98}>{money(a.REVENUE - b.REVENUE, { sign: true })} vs budget</V> · {pct(((a.REVENUE - data.py.REVENUE) / data.py.REVENUE) * 100, 1, true)} vs PY</> },
          { label: 'EBITDA', value: money(a.EBITDA), sub: <><V bad={varE < -Math.abs(b.EBITDA) * 0.02}>{money(varE, { sign: true })} vs budget</V> · margin {pct(ka.margin)}</> },
          { label: 'Occupancy', value: pct(ka.occupancy), sub: <><V bad={ka.occupancy < b.occupancy - 1}>{pts(ka.occupancy - b.occupancy)} vs budget</V> · {pts(ka.occupancy - kpy.occupancy)} vs PY</> },
          { label: mode === 'FY' ? 'Cash, end of year' : `Cash, ${monthLong(asOf)}`, value: money(a.cash), sub: <>RAD liability {money(a.rad)}</> },
        ].map((s) => <div key={s.label} className="px-5 py-4"><Stat label={s.label} value={s.value} sub={s.sub} /></div>)}
      </Panel>

      <div className="grid grid-cols-12 items-start gap-5">
        <div className="col-span-7 space-y-5">
          <Panel title={`What moved EBITDA against budget`} meta="Largest movements by home and P&L line. Click a line to open it in the P&L.">
            <Bridge bridge={data.bridge} onOpen={(home) => navigate(`/?sheet=${home.toLowerCase()}`)} />
          </Panel>
          <Panel title="Homes" meta={periodText} bodyClassName="p-0">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="border-b border-border text-xs text-muted-foreground">
              <th className="px-4 py-2 text-left font-medium">Home</th>
              <th className="px-4 py-2 text-right font-medium">Beds</th>
              <th className="px-4 py-2 text-right font-medium">Occupancy</th>
              <th className="px-4 py-2 text-right font-medium">Revenue</th>
              <th className="px-4 py-2 text-right font-medium">EBITDA</th>
              <th className="px-4 py-2 text-right font-medium">vs budget</th>
              <th className="px-4 py-2 text-right font-medium">Margin</th>
              <th className="px-4 py-2 text-right font-medium">Labour % revenue</th>
            </tr>
          </thead>
          <tbody>
            {data.byHome.map((h) => {
              const adverse = h.varEbitda < -Math.abs(h.budget) * 0.05;
              return (
                <tr key={h.id} onClick={() => navigate(`/?sheet=${h.id.toLowerCase()}`)} className={cn('cursor-pointer border-b border-border last:border-0 hover:bg-accent', scope === h.id && 'bg-accent')}>
                  <td className="px-4 py-2.5 font-medium">{h.name}</td>
                  <td className="num px-4 py-2.5 text-right text-muted-foreground">{h.beds}</td>
                  <td className="num px-4 py-2.5 text-right">{pct(h.k.occupancy)}</td>
                  <td className="num px-4 py-2.5 text-right">{money(h.k.revenue)}</td>
                  <td className="num px-4 py-2.5 text-right">{money(h.k.ebitda)}</td>
                  <td className="px-4 py-2.5 text-right"><Var value={h.varEbitda} text={money(h.varEbitda, { sign: true })} adverse={adverse} /></td>
                  <td className="num px-4 py-2.5 text-right">{pct(h.k.margin)}</td>
                  <td className="num px-4 py-2.5 text-right">{pct(h.k.labourPct)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Panel>
        </div>
        <CommentaryPanel scope={scope} mode={mode} period={asOf.slice(0, 7)} className="sticky top-20 col-span-5" />
      </div>
    </div>
  );
}

function Bridge({ bridge, onOpen }: { bridge: ReturnType<typeof ebitdaBridge>; onOpen: (home: string, line: string) => void }) {
  const max = Math.max(...bridge.steps.map((s) => Math.abs(s.impact)), Math.abs(bridge.other), 1);
  const Row = ({ label, sub, value, bar, total, first, onClick }: { label: string; sub?: string; value: number; bar?: boolean; total?: boolean; first?: boolean; onClick?: () => void }) => (
    <div onClick={onClick} className={cn('grid grid-cols-[minmax(0,1fr)_96px_minmax(0,1fr)] items-center gap-4 py-2', total ? 'font-semibold' : '', total && !first && 'border-t border-border', onClick && 'group cursor-pointer rounded-md hover:bg-accent')}>
      <div className="min-w-0 truncate pl-1 text-[13px]">
        {label}{sub && <span className="text-muted-foreground"> · {sub}</span>}
      </div>
      <div className={cn('num text-right text-[13px]', !total && value < 0 ? 'text-destructive' : '')}>{total ? money(value) : money(value, { sign: true })}</div>
      <div className="relative h-4">
        {bar && (
          <>
            <div className="absolute inset-y-0 left-1/2 w-px bg-border" />
            <div className={cn('absolute inset-y-0.5 rounded-sm', value < 0 ? 'right-1/2 bg-destructive/75' : 'left-1/2 bg-foreground/55')}
              style={{ width: `${(Math.abs(value) / max) * 50}%` }} />
          </>
        )}
        {onClick && <ArrowRight className="absolute right-1 top-0 size-4 text-muted-foreground opacity-0 group-hover:opacity-100" />}
      </div>
    </div>
  );
  return (
    <div>
      <Row label="Budget EBITDA" value={bridge.budget} total first />
      {bridge.steps.map((s) => <Row key={s.home + s.line} label={s.homeName} sub={s.lineName} value={s.impact} bar onClick={() => onOpen(s.home, s.line)} />)}
      <Row label="All other lines and homes" value={bridge.other} bar />
      <Row label="Actual EBITDA" value={bridge.actual} total />
    </div>
  );
}

function CommentaryPanel({ scope, mode, period, className }: { scope: string; mode: Mode; period: string; className?: string }) {
  const [c, setC] = useState<Commentary | null>(null);
  const [state, setState] = useState<'loading' | 'drafting' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [showWorking, setShowWorking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const qs = `period=${period}&scope=${scope}&mode=${mode}`;

  const redraft = async () => {
    setState('drafting');
    try { setC(await api<Commentary>('/api/commentary/draft', { json: { period, scope, mode } })); setState('ready'); } catch (e) { setError((e as Error).message); setState('error'); }
  };
  useEffect(() => {
    let live = true;
    setState('loading'); setEditing(false);
    api<Commentary | null>(`/api/commentary?${qs}`).then((x) => {
      if (!live) return;
      if (x) { setC(x); setState('ready'); } else void redraft();
    }).catch((e) => { setError((e as Error).message); setState('error'); });
    return () => { live = false; };
  }, [qs]);

  const factMap = new Map((c?.facts ?? []).map((f) => [f.id, f]));
  const save = async () => {
    if (!c) return;
    const lines = draft.split('\n').map((l) => l.trim()).filter(Boolean);
    const [headline, ...rest] = lines;
    const body = { ...c, headline: headline ?? c.headline, sentences: rest.map((t) => ({ text: t, facts: c.sentences.find((s) => s.text === t)?.facts ?? [] })) };
    setC(await api<Commentary>('/api/commentary', { method: 'PUT', json: { period, scope, mode, body } }));
    setEditing(false);
  };
  const by = c?.source === 'edited' ? `Edited by ${c.edited_by}` : 'Drafted by the overnight close check from the closed numbers';
  return (
    <Panel className={className} title="Commentary" meta={state === 'ready' ? by : 'Draft for the CFO pack'}
      action={state === 'ready' && !editing ? (
        <>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => { setDraft([c!.headline, ...c!.sentences.map((s) => s.text)].join('\n')); setEditing(true); }}><PencilLine className="size-3.5" /> Edit</Button>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={redraft}><RotateCcw className="size-3.5" /> Redraft</Button>
        </>
      ) : null}>
      {(state === 'loading' || state === 'drafting') && (
        <div className="space-y-2.5">
          {state === 'drafting' && <p className="text-xs text-muted-foreground">Drafting from the closed numbers…</p>}
          <Skeleton className="h-4 w-11/12" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-10/12" />
        </div>
      )}
      {state === 'error' && <p className="text-sm text-destructive">Couldn't load the commentary: {error}</p>}
      {state === 'ready' && c && !editing && (
        <div className="space-y-3">
          <p className="text-[15px] font-medium leading-snug text-foreground">{c.headline}</p>
          <div className="space-y-2.5 text-[13px] leading-normal text-foreground">
            {c.sentences.map((s, i) => (
              <Tooltip key={i}>
                <TooltipTrigger asChild>
                  <p className="-mx-1.5 cursor-default rounded px-1.5 py-0.5 hover:bg-accent">{s.text}</p>
                </TooltipTrigger>
                {s.facts.length > 0 && (
                  <TooltipContent side="left" className="max-w-xs">
                    <div className="mb-1 text-[11px] opacity-70">From the closed numbers</div>
                    {s.facts.map((f) => factMap.get(f)).filter(Boolean).map((f) => <div key={f!.id} className="num text-xs">{f!.label}: <b>{f!.value}</b></div>)}
                  </TooltipContent>
                )}
              </Tooltip>
            ))}
          </div>
          <button className="text-xs font-medium text-muted-foreground hover:text-foreground" onClick={() => setShowWorking((v) => !v)}>{showWorking ? 'Hide working' : 'Show working'}</button>
          {showWorking && (
            <div className="rounded-md border border-border">
              {c.facts.map((f) => (
                <div key={f.id} className="flex justify-between gap-3 border-b border-border px-3 py-1.5 text-xs last:border-0">
                  <span className="text-muted-foreground">{f.label}</span><span className="num font-medium">{f.value}</span>
                </div>
              ))}
              <p className="px-3 py-2 text-[11px] text-muted-foreground">Every figure in the commentary must match one of these. Sentences with any other number are dropped before you see them.</p>
            </div>
          )}
        </div>
      )}
      {editing && (
        <div className="space-y-2">
          <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={9} className="text-[13px] leading-relaxed" />
          <p className="text-[11px] text-muted-foreground">First line is the headline. One sentence per line.</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>Cancel</Button>
            <Button size="sm" onClick={save}>Save</Button>
          </div>
        </div>
      )}
    </Panel>
  );
}
