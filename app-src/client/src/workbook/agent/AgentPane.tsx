// The workbook agent: a persistent pane beside the sheet. The loop runs here, next to the workbook: the server
// returns the model's next message, tool calls run against the live sheet and engine (tools.ts), and changes land
// in the sheet as tracked suggestions or approved actions. Threads are saved per version in Lakebase.
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, ArrowUpRight, Check, ChevronDown, ChevronRight, Plus, Square, X } from 'lucide-react';
import { api } from '@/lib/plan';
import { getPageContext } from '@/lib/pageContext';
import { cn } from '@/lib/utils';
import { commentKey, historyFor, runTool, type Comment, type Inspect, type Suggestion, type WbEnv } from './tools';

export type Mode = 'suggest' | 'edit' | 'view';
const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: 'suggest', label: 'Suggesting', hint: 'Changes appear as tracked suggestions you accept or reject. New rows, versions and publishing ask first.' },
  { id: 'edit', label: 'Editing', hint: 'Changes apply directly and are saved to this version, with history.' },
  { id: 'view', label: 'Viewing', hint: 'Reads and explains only. Nothing in the workbook changes.' },
];
const ASK = new Set(['add_row', 'create_version', 'publish_sheet_lines']);
const STARTERS: Record<string, string[]> = {
  '/': [
    'Why is Coral Pines behind budget, and what would close the gap without breaking care minutes?',
    "Is Daniel's occupancy outlook for Coral Pines realistic?",
    'Add a hospital liaison nurse at Coral Pines, 0.6 FTE from January',
  ],
  '/pack': [
    'What drove EBITDA against budget year to date?',
    'Is the commentary missing anything the CFO should know?',
    'Which home is furthest behind budget, and is the November reforecast likely to recover it?',
  ],
  '/inbox': [
    'Which of these decisions matters most, and why?',
    'For the Coral Pines enquiries card, which option would you choose?',
    'Draft a short note to the CFO on what needs a decision this week',
  ],
};
const PAGE_HINT: Record<string, string> = {
  '/pack': "You're on the Pack. Ask about the October numbers or the commentary. Anything that changes or points at the sheet opens the workbook.",
  '/inbox': "You're on the Inbox. Ask about a card or its options. Approving stays with you on the card.",
};

interface LlmMsg { role: 'user' | 'assistant' | 'tool'; content: string; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]; tool_call_id?: string }
type Item =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; id: string; name: string; args: Record<string, unknown>; status: 'running' | 'done' | 'error' | 'declined'; result?: unknown }
  | { kind: 'approval'; id: string; name: string; args: Record<string, unknown>; status: 'pending' | 'approved' | 'declined' }
  | { kind: 'note'; text: string };

interface Props {
  env: WbEnv | null; scenario: string; inspect: Inspect | null; activeSheet: string | null;
  suggestions: Suggestion[]; onAccept: (id: string) => void; onReject: (id: string) => void; onShow: (id: string) => void;
  comments: Comment[]; onCellLink: (ref: string) => void; page: string;
}

export function AgentPane(p: Props) {
  const [mode, setMode] = useState<Mode>('suggest');
  const [items, setItems] = useState<Item[]>([]);
  const [running, setRunning] = useState(false);
  const [text, setText] = useState('');
  const [threadId, setThreadId] = useState(() => newId());
  const [threads, setThreads] = useState<{ thread_id: string; title: string; updated_at: string }[]>([]);
  const [showThreads, setShowThreads] = useState(false);
  const [detail, setDetail] = useState(false);
  const llm = useRef<LlmMsg[]>([]);
  const stop = useRef(false);
  const approvals = useRef(new Map<string, (ok: boolean) => void>());
  const seen = useRef(new Map<string, Suggestion['status']>()); // suggestion status the agent last knew
  const scroller = useRef<HTMLDivElement>(null);
  const envRef = useRef(p.env); envRef.current = p.env;
  const propsRef = useRef(p); propsRef.current = p;
  const itemsRef = useRef(items); itemsRef.current = items;

  const loadThreads = useCallback(() => { void api<typeof threads>(`/api/agent/threads?scenario=${p.scenario}`).then(setThreads).catch(() => {}); }, [p.scenario]);
  useEffect(loadThreads, [loadThreads]);
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' }); }, [items, running]);

  const push = (it: Item) => setItems((xs) => [...xs, it]);
  const patch = (id: string, f: (it: Item) => Item) => setItems((xs) => xs.map((x) => ('id' in x && x.id === id ? f(x) : x)));

  function context(): string {
    const q = propsRef.current; const onSheet = q.page === '/';
    const lines = [`[Context] Mode: ${MODES.find((m) => m.id === mode)!.label}. Page: ${onSheet ? 'Workbook' : getPageContext() || q.page}. Workbook tab${onSheet ? '' : ' (in the background)'}: ${q.activeSheet ?? 'none'}.`];
    if (q.inspect) lines.push(`Selected: ${q.inspect.title} (${q.inspect.ref}) = ${q.inspect.valueText || 'empty'}; ${q.inspect.kind}${q.inspect.formula ? `; formula ${q.inspect.formula}` : ''}.`);
    const pend = q.suggestions.filter((s) => s.status === 'pending');
    lines.push(pend.length ? `Pending suggestions: ${pend.map((s) => `"${s.title}" (${s.id})`).join('; ')}.` : 'Pending suggestions: none.');
    const resolved = q.suggestions.filter((s) => s.status !== 'pending' && seen.current.get(s.id) !== s.status);
    if (resolved.length) lines.push(`Since your last reply the user ${resolved.map((s) => `${s.status} "${s.title}"`).join('; ')}.`);
    for (const s of q.suggestions) seen.current.set(s.id, s.status);
    const so = envRef.current?.sheetOnly() ?? [];
    if (so.length) lines.push(`Sheet-only lines (not yet published): ${so.map((s) => `${s.label} on ${s.sheetId}`).join('; ')}.`);
    return lines.join('\n');
  }

  async function send(msg: string) {
    const env = envRef.current; if (!msg.trim() || running || !env) return;
    setText(''); setRunning(true); stop.current = false;
    push({ kind: 'user', text: msg });
    llm.current.push({ role: 'user', content: `${context()}\n\n${msg}` });
    try {
      for (let step = 0; step < 18 && !stop.current; step++) {
        const out = await api<{ text: string; tool_calls: NonNullable<LlmMsg['tool_calls']>; checked: string; flagged?: string[] }>('/api/agent/step', { json: { mode, messages: llm.current } });
        if (out.flagged?.length) console.warn(`[agent] figure check ${out.checked}: ${out.flagged.join(', ')}`);
        llm.current.push({ role: 'assistant', content: out.text ?? '', ...(out.tool_calls?.length ? { tool_calls: out.tool_calls } : {}) });
        if (out.text?.trim()) push({ kind: 'assistant', text: out.text.trim() });
        if (!out.tool_calls?.length) break;
        for (const tc of out.tool_calls) {
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* the tool reports bad args */ }
          const name = tc.function.name;
          let result: unknown;
          if (stop.current) result = { error: 'Stopped by the user.' };
          else if (mode === 'suggest' && ASK.has(name) && !(await approve(tc.id, name, args))) {
            push({ kind: 'tool', id: `${tc.id}-t`, name, args, status: 'declined' });
            result = { declined: true, message: 'The user declined this. Do not retry it; ask what they would prefer if needed.' };
          } else {
            push({ kind: 'tool', id: `${tc.id}-t`, name, args, status: 'running' });
            try {
              result = await runTool(name, mode === 'edit' && name === 'propose_inputs' ? { ...args, __apply: true } : args, env);
              patch(`${tc.id}-t`, (x) => ({ ...x, status: 'done', result } as Item));
            } catch (e) {
              result = { error: (e as Error).message };
              patch(`${tc.id}-t`, (x) => ({ ...x, status: 'error', result } as Item));
            }
          }
          const body = JSON.stringify(result);
          llm.current.push({ role: 'tool', tool_call_id: tc.id, content: body.length > 14000 ? `${body.slice(0, 14000)}… (truncated)` : body });
        }
      }
      if (stop.current) push({ kind: 'note', text: 'Stopped.' });
    } catch (e) {
      push({ kind: 'note', text: `Something went wrong: ${(e as Error).message}` });
    } finally {
      setRunning(false);
      setTimeout(() => void save(itemsRef.current), 50);
    }
  }

  function approve(id: string, name: string, args: Record<string, unknown>) {
    push({ kind: 'approval', id, name, args, status: 'pending' });
    return new Promise<boolean>((resolve) => approvals.current.set(id, (ok) => { patch(id, (x) => ({ ...x, status: ok ? 'approved' : 'declined' } as Item)); approvals.current.delete(id); resolve(ok); }));
  }

  async function save(xs: Item[]) {
    const first = xs.find((x) => x.kind === 'user') as { text: string } | undefined; if (!first) return;
    await api(`/api/agent/threads/${threadId}`, { method: 'PUT', json: { scenario: p.scenario, title: first.text.slice(0, 120), messages: { llm: llm.current, ui: xs, suggestions: propsRef.current.suggestions.map((s) => ({ id: s.id, title: s.title, status: s.status })) } } }).catch(() => {});
    loadThreads();
  }
  async function openThread(id: string) {
    const t = await api<{ messages: { llm: LlmMsg[]; ui: Item[] } } | null>(`/api/agent/threads/${id}`).catch(() => null);
    if (!t) return;
    llm.current = t.messages.llm ?? []; setItems((t.messages.ui ?? []).map((x) => (x.kind === 'tool' && x.status === 'running' ? { ...x, status: 'error' } : x.kind === 'approval' && x.status === 'pending' ? { ...x, status: 'declined' } : x)));
    setThreadId(id); setShowThreads(false);
  }
  function newThread() { if (running) return; llm.current = []; setItems([]); setThreadId(newId()); setShowThreads(false); }

  const i = p.inspect;
  const cellComments = i?.key && i.home ? p.comments.filter((c) => c.cell === commentKey(i)) : [];
  const history = i && p.env ? historyFor(p.env, i) : [];

  // ---- width: drag the left edge (or use arrow keys on it); double-click resets
  const [width, setWidth] = useState(() => clampW(Number(localStorage.getItem('pw.agentWidth')) || DEFAULT_W));
  const [dragging, setDragging] = useState(false);
  useEffect(() => { localStorage.setItem('pw.agentWidth', String(width)); }, [width]);
  useEffect(() => { const f = () => setWidth((w) => clampW(w)); window.addEventListener('resize', f); return () => window.removeEventListener('resize', f); }, []);
  const drag = useRef<{ x: number; w: number } | null>(null);
  const onDown = (e: React.PointerEvent) => { (e.target as HTMLElement).setPointerCapture(e.pointerId); drag.current = { x: e.clientX, w: width }; setDragging(true); document.body.style.userSelect = 'none'; };
  const onMove = (e: React.PointerEvent) => { if (drag.current) setWidth(clampW(drag.current.w + drag.current.x - e.clientX)); };
  const onUp = () => { drag.current = null; setDragging(false); document.body.style.userSelect = ''; };
  const onKey = (e: React.KeyboardEvent) => { if (e.key === 'ArrowLeft') { e.preventDefault(); setWidth((w) => clampW(w + 24)); } if (e.key === 'ArrowRight') { e.preventDefault(); setWidth((w) => clampW(w - 24)); } };

  return (
    <div className="ai-wash ai-pane relative flex shrink-0 py-2 pr-2" style={{ width }}>
      {/* resize handle: the gap to the left of the glass */}
      <div role="separator" aria-orientation="vertical" aria-label="Resize the assistant" aria-valuenow={width} aria-valuemin={MIN_W} aria-valuemax={MAX_W} tabIndex={0}
        onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onDoubleClick={() => setWidth(DEFAULT_W)} onKeyDown={onKey}
        title="Drag to resize · double-click to reset"
        className="group flex w-2.5 shrink-0 cursor-col-resize items-center justify-center">
        <span className={cn('h-10 w-[3px] rounded-full transition-[background-color,height] duration-200', dragging ? 'h-16 bg-[var(--ai-ink)]/60' : 'bg-[var(--ai-ink)]/0 group-hover:h-14 group-hover:bg-[var(--ai-ink)]/35 group-focus-visible:bg-[var(--ai-ink)]/45')} />
      </div>
      {dragging && <div className="fixed inset-0 z-50 cursor-col-resize" />}

      <aside className={cn('ai-glass relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-[18px]', running && 'is-working')}>
        {/* header */}
        <div className="flex items-center gap-2 px-4 pb-2 pt-3">
          <div className="relative min-w-0 flex-1">
            <button onClick={() => setShowThreads((v) => !v)} className="flex max-w-full items-center gap-1.5 rounded-md py-0.5 text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--ai-text)]">
              <span className="truncate">Assistant</span><ChevronDown className={cn('size-3.5 shrink-0 text-[var(--ai-text-2)] transition-transform duration-200', showThreads && 'rotate-180')} />
            </button>
            {showThreads && (
              <div className="ai-glass ai-rise absolute left-0 top-8 z-20 w-[min(340px,calc(100%+120px))] rounded-xl p-1">
                <button onClick={newThread} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] hover:bg-white/70"><Plus className="size-3.5 text-[var(--ai-ink)]" /> New conversation</button>
                {threads.length > 0 && <div className="px-2.5 pb-1 pt-2 text-[11px] text-[var(--ai-text-2)]">Earlier in this version</div>}
                <div className="max-h-72 overflow-y-auto">
                  {threads.map((t) => (
                    <button key={t.thread_id} onClick={() => void openThread(t.thread_id)} className={cn('block w-full truncate rounded-lg px-2.5 py-1.5 text-left text-[12.5px] hover:bg-white/70', t.thread_id === threadId && 'bg-[var(--ai-tint)]/70')}>{t.title}</button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <label className="sr-only" htmlFor="ai-mode">Mode</label>
          <div className="relative">
            <select id="ai-mode" value={mode} onChange={(e) => setMode(e.target.value as Mode)} title={MODES.find((m) => m.id === mode)!.hint}
              className="ai-surface h-7 cursor-pointer appearance-none rounded-full border-0 pl-3 pr-7 text-[12px] font-medium text-[var(--ai-text)] outline-none">
              {MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2 top-1/2 size-3 -translate-y-1/2 text-[var(--ai-text-2)]" />
          </div>
          <button onClick={newThread} title="New conversation" aria-label="New conversation" className="flex size-7 items-center justify-center rounded-full text-[var(--ai-text-2)] transition-colors hover:bg-white/70 hover:text-[var(--ai-text)]"><Plus className="size-4" /></button>
        </div>

        {/* selected cell */}
        <div className="px-3 pb-2">
          <div className="ai-surface rounded-xl px-3 py-2.5 text-[12.5px]">
            {!i ? <div className="text-[var(--ai-text-2)]">{PAGE_HINT[p.page] ?? 'Select a cell to see its formula, where it comes from and who changed it.'}</div> : (
              <>
                <div className="flex items-baseline justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[11px] text-[var(--ai-text-2)]">{i.kind}</div>
                    <div className="truncate font-semibold" title={i.title}>{i.title}</div>
                  </div>
                  <div className="num shrink-0 text-[18px] font-semibold tracking-[-0.02em]">{i.valueText || '–'}</div>
                </div>
                {i.formula && <code className="mt-2 block truncate rounded-md bg-white/70 px-2 py-1 font-mono text-[11.5px] text-[var(--ai-text)] shadow-[0_0_0_1px_var(--ai-line)]" title={i.formula}>{i.formula}</code>}
                {(i.reads.length > 0 || i.source || i.budgetText || cellComments.length > 0 || history.length > 0) && (
                  <button onClick={() => setDetail((v) => !v)} aria-expanded={detail} className="mt-2 flex items-center gap-1 text-[11.5px] text-[var(--ai-text-2)] hover:text-[var(--ai-text)]">
                    <ChevronRight className={cn('size-3 transition-transform duration-200', detail && 'rotate-90')} />
                    Details{cellComments.length ? ` · ${cellComments.length} comment${cellComments.length > 1 ? 's' : ''}` : ''}{history.length ? ` · ${history.length} change${history.length > 1 ? 's' : ''}` : ''}
                  </button>
                )}
                {detail && (
                  <div className="ai-rise mt-2 max-h-[36vh] space-y-3 overflow-y-auto pr-1">
                    {i.source && <Field label="Source">{i.source}</Field>}
                    {i.reads.length > 0 && <Field label={i.spilledFrom ? `Reads (formula spills from ${i.spilledFrom})` : 'Reads'}>{i.reads.map((r) => <div key={r.name} className="num flex justify-between gap-2"><span className="text-[var(--ai-text-2)]">{r.name}</span><span>{r.text}</span></div>)}</Field>}
                    {i.budgetText && <Field label="FY27 budget">{i.budgetText}</Field>}
                    {cellComments.length > 0 && <Field label="Comments">{cellComments.map((c) => (
                      <div key={c.comment_id} className={cn('mb-1.5 rounded-lg px-2.5 py-2', c.author_role === 'AI' ? 'bg-[var(--ai-tint)]/70' : 'bg-white/70 shadow-[0_0_0_1px_var(--ai-line)]')}>
                        <div className="text-[11px] font-medium">{c.author} <span className="font-normal text-[var(--ai-text-2)]">· {c.author_role}</span></div>
                        <div className="leading-snug">{c.body}</div>
                        {c.author_role === 'AI' && <button onClick={() => setText(`About the ${c.author} comment on ${i.title}: `)} className="ai-link mt-1 text-[11.5px] font-medium">Discuss</button>}
                      </div>
                    ))}</Field>}
                    {history.length > 0 && <Field label="History">{history.slice(0, 5).map((h, k) => (
                      <div key={k} className="mb-1"><span className="num">{h.old_value ?? 'October forecast'} → <b>{h.new_value}</b></span> <span className="text-[11px] text-[var(--ai-text-2)]">· {h.changed_by.split('@')[0]} · {new Date(h.changed_at).toLocaleString('en-AU', { dateStyle: 'medium', timeStyle: 'short' })}</span></div>
                    ))}</Field>}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* thread */}
        <div ref={scroller} className="ai-fade min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 pb-4 pt-3 text-[13px] leading-[1.55] [&_li]:leading-[1.55] [&_p]:leading-[1.55]">
          {items.length === 0 && (
            <div className="ai-rise pt-1">
              <p className="mb-3 text-[var(--ai-text-2)]">Ask about any number, or ask for a change. I read the sheet and the governed model, and my changes come into the sheet as suggestions for you to accept.</p>
              <div className="space-y-1.5">
                {(STARTERS[p.page] ?? STARTERS['/']).map((s) => (
                  <button key={s} onClick={() => void send(s)} disabled={!p.env} className="ai-surface group flex w-full items-start gap-2 rounded-xl px-3 py-2.5 text-left text-[12.5px] leading-snug text-[var(--ai-text)] transition-[background-color,transform] duration-200 hover:-translate-y-px hover:bg-white/80 disabled:opacity-50">
                    <span className="flex-1">{s}</span><ArrowUpRight className="mt-0.5 size-3.5 shrink-0 text-[var(--ai-ink)] opacity-0 transition-opacity group-hover:opacity-100" />
                  </button>
                ))}
              </div>
            </div>
          )}
          {blocks(items).map((b, k) => {
            if (b.kind === 'tools') return <ToolTrace key={k} items={b.items} onCell={p.onCellLink} />;
            const it = b;
            if (it.kind === 'user') return <div key={k} className="ai-rise ml-8 flex justify-end"><div className="rounded-2xl rounded-br-md bg-white/85 px-3.5 py-2 text-[var(--ai-text)] shadow-[0_0_0_1px_var(--ai-line),0_6px_16px_-10px_oklch(0.35_0.14_293/0.35)]">{it.text}</div></div>;
            if (it.kind === 'assistant') return <div key={k} className="ai-rise"><Markdown text={it.text} onCell={p.onCellLink} /></div>;
            if (it.kind === 'note') return <div key={k} className="text-[12px] text-[var(--ai-text-2)]">{it.text}</div>;
            if (it.kind === 'approval') return <ApprovalCard key={k} it={it} onDecide={(ok) => approvals.current.get(it.id)?.(ok)} />;
            const sid = (it.result as { suggestion_id?: string })?.suggestion_id;
            const s = p.suggestions.find((x) => x.id === sid);
            return s ? <SuggestionCard key={k} s={s} onAccept={() => p.onAccept(s.id)} onReject={() => p.onReject(s.id)} onShow={() => p.onShow(s.id)} onCell={p.onCellLink} /> : <ToolTrace key={k} items={[it]} onCell={p.onCellLink} />;
          })}
          {running && <div className="flex items-center gap-2 text-[12px] text-[var(--ai-text-2)]"><span className="ai-dot-live size-1.5 rounded-full bg-[var(--ai-ink)]" /> Working</div>}
        </div>

        {/* composer */}
        <form className="px-3 pb-3" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
          <div className="ai-surface ai-field relative rounded-2xl bg-white/75 transition-shadow">
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} disabled={!p.env} aria-label="Message the assistant"
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(text); } }}
              placeholder={mode === 'view' ? 'Ask about the workbook' : 'Ask about the workbook, or ask for a change'}
              className="block w-full resize-none rounded-2xl border-0 bg-transparent px-3.5 pb-1 pt-2.5 text-[13px] text-[var(--ai-text)] caret-[var(--ai-ink)] outline-none placeholder:text-[var(--ai-text-2)]/80" />
            <div className="flex items-center gap-2 px-3.5 pb-2">
              <div className="min-w-0 flex-1 truncate text-[11px] text-[var(--ai-text-2)]">{i ? `Context: ${i.title}` : p.page === '/pack' ? 'Context: the October pack' : p.page === '/inbox' ? 'Context: the inbox' : 'No cell selected'}</div>
              {running
                ? <button type="button" onClick={() => { stop.current = true; for (const f of approvals.current.values()) f(false); }} title="Stop" aria-label="Stop" className="flex size-7 items-center justify-center rounded-full bg-[var(--ai-text)] text-white"><Square className="size-2.5 fill-current" /></button>
                : <button type="submit" disabled={!text.trim() || !p.env} aria-label="Send" className="flex size-7 items-center justify-center rounded-full bg-[var(--ai-ink)] text-white shadow-[0_4px_12px_-4px_oklch(0.43_0.19_293/0.6)] transition-[opacity,transform] hover:scale-105 disabled:scale-100 disabled:bg-[var(--ai-text-2)]/30 disabled:shadow-none"><ArrowUp className="size-3.5" /></button>}
            </div>
          </div>
        </form>
      </aside>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- pieces
const MIN_W = 340, MAX_W = 820, DEFAULT_W = 420;
const clampW = (w: number) => Math.round(Math.min(Math.min(MAX_W, (typeof window !== 'undefined' ? window.innerWidth : 1600) - 480), Math.max(MIN_W, w)));
type ToolItem = Extract<Item, { kind: 'tool' }>;
/** Consecutive tool calls render as one trace; a finished suggestion breaks out as its card. */
function blocks(items: Item[]): (Exclude<Item, ToolItem> | ToolItem | { kind: 'tools'; items: ToolItem[] })[] {
  const out: (Exclude<Item, ToolItem> | ToolItem | { kind: 'tools'; items: ToolItem[] })[] = [];
  for (const it of items) {
    if (it.kind === 'tool' && !(it.name === 'propose_inputs' && it.status === 'done')) {
      const last = out.at(-1);
      if (last && last.kind === 'tools') last.items.push(it); else out.push({ kind: 'tools', items: [it] });
    } else out.push(it);
  }
  return out;
}
const newId = () => `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const TAB: Record<string, string> = { assumptions: 'Assumptions', lgv: 'Laurel Grove', crp: 'Coral Pines', klg: 'Kestrel Gardens', slb: 'Saltbush Bay', nbr: 'Northbrook', consolidated: 'Consolidated', versions: 'Versions' };
const tab = (s: unknown) => TAB[String(s ?? '').toLowerCase()] ?? String(s ?? '');
const homeTab = (h: unknown) => tab(String(h ?? '').toLowerCase());

function describe(name: string, a: Record<string, unknown>): { text: string; ref?: string } {
  switch (name) {
    case 'read_range': return { text: `Read ${tab(a.sheet)} ${String(a.range ?? '').toUpperCase()}`, ref: `${String(a.sheet).toLowerCase()}!${String(a.range ?? '').toUpperCase()}` };
    case 'find_rows': return { text: `Looked for rows matching "${a.text}"` };
    case 'trace_cell': return { text: `Traced ${tab(a.sheet)} ${String(a.cell).toUpperCase()}`, ref: `${String(a.sheet).toLowerCase()}!${String(a.cell).toUpperCase()}` };
    case 'explain_variance': return { text: `Broke down ${homeTab(a.home)} ${a.line ?? 'EBITDA'} against budget, by driver` };
    case 'check_guardrails': return { text: `Checked care minutes and the liquidity floor${a.home ? ` for ${homeTab(a.home)}` : ''}` };
    case 'what_if': return { text: `Tested ${(a.changes as unknown[] | undefined)?.length ?? 0} change${(a.changes as unknown[] | undefined)?.length === 1 ? '' : 's'} on the model (sheet unchanged)` };
    case 'plan_options': return { text: `Ran the planner for ${homeTab(a.home)}` };
    case 'goal_seek': return { text: `Goal seek on ${String(a.driver ?? '').replace(/_/g, ' ')} at ${homeTab(a.home)}` };
    case 'compare_versions': return { text: 'Compared versions', ref: 'versions!A4:J10' };
    case 'leading_indicators': return { text: `Read leading indicators for ${homeTab(a.home)}` };
    case 'read_pack': return { text: `Read the ${a.mode === 'MONTH' ? 'October' : a.mode === 'FY' ? 'full-year' : 'year-to-date'} pack${a.home ? ` for ${homeTab(a.home)}` : ''}` };
    case 'ask_genie': return { text: `Asked Genie: "${String(a.question ?? '').slice(0, 90)}"` };
    case 'read_inbox': return { text: a.card ? `Read inbox card ${a.card}` : 'Read the inbox' };
    case 'select_range': return { text: `Showed you ${tab(a.sheet)} ${String(a.range ?? '').toUpperCase()}`, ref: `${String(a.sheet).toLowerCase()}!${String(a.range ?? '').toUpperCase()}` };
    case 'propose_inputs': return { text: `Suggested: ${a.title}` };
    case 'add_row': return { text: `Added "${a.label}" to ${homeTab(a.home)}` };
    case 'create_version': return { text: `Created version "${a.name}"`, ref: 'versions!A4:J10' };
    case 'add_comment': return { text: `Commented on ${tab(a.sheet)} ${String(a.cell).toUpperCase()}`, ref: `${String(a.sheet).toLowerCase()}!${String(a.cell).toUpperCase()}` };
    case 'publish_sheet_lines': return { text: 'Published sheet-only lines to the governed model' };
    default: return { text: name };
  }
}

function ToolTrace({ items, onCell }: { items: ToolItem[]; onCell: (r: string) => void }) {
  return (
    <div className="ai-rise relative py-0.5 pl-4 text-[12px] text-[var(--ai-text-2)]">
      <span aria-hidden className="absolute bottom-2 left-[4px] top-2 w-px bg-[var(--ai-line)]" />
      <div className="space-y-1">{items.map((it, k) => <ToolStep key={`${it.id}-${k}`} it={it} onCell={onCell} />)}</div>
    </div>
  );
}

function ToolStep({ it, onCell }: { it: ToolItem; onCell: (r: string) => void }) {
  const [open, setOpen] = useState(false);
  const d = describe(it.name, it.args);
  return (
    <div className="relative">
      <span aria-hidden className={cn('absolute -left-[14.5px] top-[7px] size-[6px] rounded-full ring-2 ring-white/80',
        it.status === 'running' ? 'ai-dot-live bg-[var(--ai-ink)]' : it.status === 'error' ? 'bg-destructive' : it.status === 'declined' ? 'bg-[var(--ai-text-2)]/40' : 'bg-[var(--ai-ink)]/45')} />
      <div className="flex items-center gap-1.5">
        <button onClick={() => setOpen((v) => !v)} aria-expanded={open} disabled={it.result === undefined} className="flex min-w-0 items-center gap-1 text-left transition-colors hover:text-[var(--ai-text)] disabled:hover:text-[var(--ai-text-2)]">
          <span className={cn('truncate', it.status === 'error' && 'text-destructive', it.status === 'declined' && 'line-through decoration-[var(--ai-text-2)]/50')}>{d.text}{it.status === 'declined' ? ' (declined)' : it.status === 'error' ? ' (failed)' : ''}</span>
          {it.result !== undefined && <ChevronRight className={cn('size-3 shrink-0 opacity-50 transition-transform duration-200', open && 'rotate-90')} />}
        </button>
        {d.ref && it.status !== 'declined' && <button onClick={() => onCell(d.ref!)} className="ai-link shrink-0 text-[11.5px]">show</button>}
      </div>
      {open && it.result !== undefined && <pre className="ai-rise mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-white/70 px-2.5 py-2 font-mono text-[10.5px] leading-snug text-[var(--ai-text)]/85 shadow-[0_0_0_1px_var(--ai-line)]">{JSON.stringify(it.result, null, 1)}</pre>}
    </div>
  );
}

function SuggestionCard({ s, onAccept, onReject, onShow, onCell }: { s: Suggestion; onAccept: () => void; onReject: () => void; onShow: () => void; onCell: (r: string) => void }) {
  const e = s.effect as undefined | { by_home?: { home: string; fy27_ebitda_change: string; ref: string }[]; group_fy27_ebitda_change?: string; care_minutes_after?: { home: string; months_below_target: string[] | string; status_row?: string }[]; liquidity_after?: { below_floor_months: string[] } };
  const breaches = (e?.care_minutes_after ?? []).filter((c) => Array.isArray(c.months_below_target) && c.months_below_target.length);
  const live = s.status === 'pending';
  const label = live ? (s.alternativeTo?.length ? 'Alternative' : 'Suggested change') : s.status === 'accepted' ? 'Accepted' : s.note ?? 'Rejected';
  return (
    <div className={cn('ai-rise relative overflow-hidden rounded-2xl px-3.5 py-3 transition-opacity', live
      ? 'bg-[linear-gradient(160deg,oklch(0.97_0.025_293/0.92),oklch(0.99_0.01_293/0.75))] shadow-[0_0_0_1px_oklch(0.6_0.15_293/0.28),inset_0_1px_0_oklch(1_0_0/0.9),0_14px_30px_-16px_oklch(0.4_0.17_293/0.45)]'
      : 'bg-white/55 opacity-80 shadow-[0_0_0_1px_var(--ai-line)]')}>
      <div className="flex items-center gap-1.5 text-[11.5px]">
        {s.status === 'accepted' ? <Check className="size-3 text-[var(--ai-ink)]" /> : <span className={cn('size-2 rounded-[3px]', live ? 'bg-[var(--ai-tint)] ring-1 ring-[var(--ai-ink)]' : 'bg-[var(--ai-text-2)]/25')} />}
        <span className={cn('font-medium', live || s.status === 'accepted' ? 'text-[var(--ai-ink)]' : 'text-[var(--ai-text-2)]')}>{label}</span>
        {live && s.previewed === false && <span className="text-[var(--ai-text-2)]">· not shown in the sheet</span>}
      </div>
      <div className="mt-0.5 text-[13.5px] font-semibold leading-snug tracking-[-0.01em]">{s.title}</div>
      {s.rationale && <div className="mt-1 text-[12px] leading-snug text-[var(--ai-text-2)]">{s.rationale}</div>}
      <div className="mt-2.5 space-y-1 border-t border-[var(--ai-line)] pt-2.5 text-[12px]">
        <div className="flex justify-between gap-3"><span className="text-[var(--ai-text-2)]">{s.cells.length} input cells</span>{e?.group_fy27_ebitda_change && <span>Group FY27 EBITDA <b className="num font-semibold">{e.group_fy27_ebitda_change}</b></span>}</div>
        {(e?.by_home ?? []).slice(0, 3).map((h) => <div key={h.home} className="flex justify-between gap-3"><button onClick={() => onCell(h.ref)} className="ai-link">{homeTab(h.home)} EBITDA</button><span className="num">{h.fy27_ebitda_change}</span></div>)}
        {breaches.length ? breaches.map((b) => <div key={b.home} className="text-destructive"><button onClick={() => b.status_row && onCell(b.status_row)} className="underline decoration-destructive/40 underline-offset-[3px] hover:decoration-destructive">Care minutes below target at {homeTab(b.home)}</button>: {(b.months_below_target as string[]).join(', ')}</div>)
          : <div className="flex items-center gap-1 text-success"><Check className="size-3" /> Care minutes stay at or above target</div>}
        {e?.liquidity_after?.below_floor_months?.length ? <div className="text-destructive">Cash below the liquidity floor: {e.liquidity_after.below_floor_months.join(', ')}</div> : null}
      </div>
      {live && (
        <div className="mt-3 flex items-center gap-2">
          <button onClick={onAccept} className="flex items-center gap-1 rounded-full bg-[var(--ai-ink)] px-3 py-1.5 text-[12px] font-medium text-white shadow-[0_4px_12px_-4px_oklch(0.43_0.19_293/0.6)] transition-transform hover:-translate-y-px active:translate-y-0"><Check className="size-3.5" /> Accept</button>
          <button onClick={onReject} className="flex items-center gap-1 rounded-full bg-white/80 px-3 py-1.5 text-[12px] font-medium text-[var(--ai-text)] shadow-[0_0_0_1px_var(--ai-line)] transition-colors hover:bg-white"><X className="size-3.5" /> Reject</button>
          <button onClick={onShow} className="ai-link ml-auto text-[12px]">{s.previewed === false ? 'Preview in sheet' : 'Show in sheet'}</button>
        </div>
      )}
    </div>
  );
}

function ApprovalCard({ it, onDecide }: { it: Extract<Item, { kind: 'approval' }>; onDecide: (ok: boolean) => void }) {
  const a = it.args;
  const what = it.name === 'add_row' ? <>Add a line to <b className="font-semibold">{homeTab(a.home)}</b>: {String(a.label)}<code className="mt-1.5 block break-words rounded-md bg-white/75 px-2 py-1 font-mono text-[11.5px] shadow-[0_0_0_1px_var(--ai-line)]">{String(a.formula)}</code><span className="mt-1 block text-[12px] text-[var(--ai-text-2)]">From {String(a.from ?? '').slice(0, 7)}, in {String(a.section ?? 'costs')}. It stays sheet-only until published.</span></>
    : it.name === 'create_version' ? <>Create a new version, <b className="font-semibold">{String(a.name)}</b>, from the November reforecast with {(a.changes as unknown[] | undefined)?.length ?? 0} driver change{(a.changes as unknown[] | undefined)?.length === 1 ? '' : 's'}. It appears on the Versions tab.</>
      : <>Publish the sheet-only lines to the governed model, so Genie, the pack and the SQL views include them.</>;
  const pending = it.status === 'pending';
  return (
    <div className={cn('ai-rise rounded-2xl px-3.5 py-3', pending ? 'bg-white/80 shadow-[0_0_0_1px_oklch(0.6_0.15_293/0.28),inset_0_1px_0_oklch(1_0_0/0.9),0_14px_30px_-16px_oklch(0.4_0.17_293/0.4)]' : 'bg-white/50 opacity-80 shadow-[0_0_0_1px_var(--ai-line)]')}>
      <div className={cn('text-[11.5px] font-medium', pending ? 'text-[var(--ai-ink)]' : 'text-[var(--ai-text-2)]')}>{pending ? 'Needs your OK' : it.status === 'approved' ? 'Approved' : 'Declined'}</div>
      <div className="mt-0.5 leading-snug">{what}</div>
      {pending && (
        <div className="mt-3 flex gap-2">
          <button onClick={() => onDecide(true)} className="rounded-full bg-[var(--ai-ink)] px-3.5 py-1.5 text-[12px] font-medium text-white shadow-[0_4px_12px_-4px_oklch(0.43_0.19_293/0.6)] transition-transform hover:-translate-y-px">Approve</button>
          <button onClick={() => onDecide(false)} className="rounded-full bg-white/80 px-3.5 py-1.5 text-[12px] font-medium shadow-[0_0_0_1px_var(--ai-line)] hover:bg-white">Decline</button>
        </div>
      )}
    </div>
  );
}

/** Minimal markdown: paragraphs, bullet and numbered lists, **bold**, `code`, and [text](cell:sheet!A1) links. */
function Markdown({ text, onCell }: { text: string; onCell: (r: string) => void }) {
  const inline = (s: string): ReactNode[] => {
    const out: ReactNode[] = []; const re = /\[([^\]]+)\]\((?:cell:)?([a-z]+![A-Z]+\d+(?::[A-Z]+\d+)?)\)|\*\*(.+?)\*\*|`([^`]+)`/g; let last = 0; let m: RegExpExecArray | null; let k = 0;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index));
      if (m[1]) { const r = m[2]; out.push(<button key={k++} onClick={() => onCell(r)} className="ai-link font-medium">{m[1]}</button>); }
      else if (m[3]) out.push(<b key={k++} className="font-semibold">{inline(m[3])}</b>);
      else if (m[4]) out.push(<code key={k++} className="rounded bg-white/70 px-1 font-mono text-[12px] shadow-[0_0_0_1px_var(--ai-line)]">{m[4]}</code>);
      last = m.index + m[0].length;
    }
    if (last < s.length) out.push(s.slice(last));
    return out;
  };
  // group lines: consecutive list items form one list; other runs of lines form paragraphs
  const isLi = (l: string) => /^\s*([-*•]|\d+\.)\s+/.test(l);
  const groups: { list: boolean; ordered: boolean; lines: string[] }[] = [];
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const l = raw.trimEnd(); const last = groups.at(-1);
    if (!l.trim()) { if (last && !last.list) groups.push({ list: false, ordered: false, lines: [] }); continue; }
    const li = isLi(l);
    if (last && last.list === li && (li || last.lines.length)) last.lines.push(l);
    else groups.push({ list: li, ordered: li && /^\s*\d+\./.test(l), lines: [l] });
  }
  return (
    <div className="space-y-2">
      {groups.filter((g) => g.lines.length).map((g, k) => {
        if (g.list) {
          const L = g.ordered ? 'ol' : 'ul';
          return <L key={k} className={cn('space-y-1 pl-5 marker:text-[var(--ai-ink)]/50', g.ordered ? 'list-decimal' : 'list-disc')}>{g.lines.map((l, j) => <li key={j}>{inline(l.replace(/^\s*([-*•]|\d+\.)\s+/, ''))}</li>)}</L>;
        }
        return <p key={k}>{g.lines.map((l, j) => <Fragment key={j}>{j ? <br /> : null}{inline(l)}</Fragment>)}</p>;
      })}
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div><div className="mb-0.5 text-[11px] font-medium text-[var(--ai-text-2)]">{label}</div><div>{children}</div></div>;
}
