// Workbook agent routes. The loop runs in the browser, next to the workbook it acts on: the browser posts the
// conversation, the server adds the system prompt and tools, calls the model and returns the next message.
// Final replies are checked so every figure traces to a tool result (one retry, then unverified sentences drop).
import type { Application, Request, Response } from 'express';
import { z } from 'zod';
import { chat, unverifiedNumbers } from '../lib/llm';
import { db } from '../lib/store';
import { leadingIndicators } from '../agent/signals';
import { askGenie } from '../agent/genie';
import { systemPrompt, toolsFor, type Mode } from '../agent/prompt';

const user = (req: Request) => String(req.headers['x-forwarded-email'] ?? req.headers['x-forwarded-preferred-username'] ?? process.env.DEV_USER_EMAIL ?? 'local.dev@ridgeline.example');
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  try { const out = await fn(req, res); if (!res.headersSent) res.json(out === undefined ? { ok: true } : out); }
  catch (e) { console.error(`[agent] ${req.method} ${req.path}:`, e); if (!res.headersSent) res.status(500).json({ error: (e as Error).message }); }
};

const Msg = z.object({
  role: z.enum(['user', 'assistant', 'tool']),
  content: z.string().nullable().default(''),
  tool_calls: z.array(z.object({ id: z.string(), type: z.literal('function').default('function'), function: z.object({ name: z.string(), arguments: z.string() }) })).optional(),
  tool_call_id: z.string().optional(),
});
type M = z.infer<typeof Msg>;

/** Figures in a reply that appear in no tool result or user message (cell links and small counts ignored). */
function unverified(text: string, messages: M[]) {
  const allowed = messages.filter((m) => m.role !== 'assistant').map((m) => m.content ?? '');
  const prose = text.replace(/\]\((?:cell:)?[a-z]+![^)]*\)/gi, ']').replace(/\b[A-Q]\d{1,3}(:[A-Q]\d{1,3})?\b/g, '');
  return [...new Set(unverifiedNumbers(prose, allowed).filter((n) => !/^\d+$/.test(n) || Number(n) > 12))];
}
function dropSentences(text: string, bad: string[]) {
  const norm = (s: string) => s.replace(/[\s,]/g, '').replace(/\.+$/, '').replace(/^\(|\)$/g, '').replace(/\.+$/, '').replace(/^-/, '').toLowerCase();
  const ok = (s: string) => !(s.match(/[A$(-]*\d[\d,.]*[KMk%]?\)?/g) ?? []).some((n) => bad.includes(norm(n)));
  // keep the line structure (lists, paragraphs); drop only the offending sentences
  return text.split('\n').map((line) => { const m = line.match(/^(\s*(?:[-*•]|\d+\.)\s+)?(.*)$/)!; const kept = m[2].split(/(?<=[.!?])\s+/).filter(ok).join(' '); return kept ? `${m[1] ?? ''}${kept}` : (m[2] ? null : ''); })
    .filter((l): l is string => l !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function registerAgent(app: Application) {
  app.post('/api/agent/step', wrap(async (req) => {
    const b = z.object({ mode: z.enum(['suggest', 'edit', 'view']).default('suggest'), messages: z.array(Msg).min(1).max(200) }).parse(req.body);
    const t0 = Date.now();
    const sys = { role: 'system', content: systemPrompt(b.mode as Mode) };
    const body = (messages: M[]) => ({ messages: [sys, ...messages.map((m) => (m.role === 'assistant' && !m.tool_calls?.length ? { role: m.role, content: m.content ?? '' } : m))], tools: toolsFor(b.mode as Mode), max_tokens: 6000 });
    let out = await chat(body(b.messages));
    let checked: 'ok' | 'retried' | 'trimmed' = 'ok'; let flagged: string[] = [];
    if (!out.tool_calls.length && out.text) {
      const bad = unverified(out.text, b.messages);
      if (bad.length) {
        console.warn('[agent] unverified figures, retrying:', bad.join(', '));
        const retry = await chat(body([...b.messages, { role: 'assistant', content: out.text }, { role: 'user', content: `Check before this reaches the user: these figures are not in any tool result or the context: ${bad.join(', ')}. Rewrite the reply using only figures that tools returned, exactly as formatted, or call a tool to get them. Reply with the rewritten answer only.` }]));
        out = retry; checked = 'retried'; flagged = bad;
        if (!out.tool_calls.length) {
          const still = unverified(out.text, b.messages);
          if (still.length) { console.warn('[agent] still unverified, trimming:', still.join(', ')); flagged = still; out = { ...out, text: dropSentences(out.text, still) || 'I could not verify those figures against the model, so I have left them out.' }; checked = 'trimmed'; }
        }
      }
    }
    return { text: out.text, tool_calls: out.tool_calls, finish_reason: out.finish_reason, usage: out.usage, ms: Date.now() - t0, checked, flagged };
  }));

  app.post('/api/agent/genie', wrap(async (req) => askGenie(z.object({ question: z.string().min(3).max(500) }).parse(req.body).question)));
  app.get('/api/agent/signals', wrap(async (req) => leadingIndicators(String(req.query.home ?? 'CRP').toUpperCase())));

  // threads: one per conversation, per version
  app.get('/api/agent/threads', wrap(async (req) => {
    const r = await db()(`SELECT thread_id, title, created_by, updated_at FROM planner.agent_thread WHERE scenario_id = $1 ORDER BY updated_at DESC LIMIT 30`, [String(req.query.scenario ?? 'REFORECAST')]);
    return r.rows;
  }));
  app.get('/api/agent/threads/:id', wrap(async (req) => {
    const r = await db()(`SELECT thread_id, title, messages, updated_at FROM planner.agent_thread WHERE thread_id = $1`, [String(req.params.id)]);
    return r.rows[0] ?? null;
  }));
  app.put('/api/agent/threads/:id', wrap(async (req) => {
    const b = z.object({ scenario: z.string(), title: z.string().max(200), messages: z.any() }).parse(req.body);
    await db()(`INSERT INTO planner.agent_thread (thread_id, scenario_id, title, messages, created_by, updated_at) VALUES ($1,$2,$3,$4,$5,now())
                ON CONFLICT (thread_id) DO UPDATE SET title = EXCLUDED.title, messages = EXCLUDED.messages, updated_at = now()`,
    [String(req.params.id), b.scenario, b.title, JSON.stringify(b.messages), user(req)]);
    return { ok: true };
  }));

  // comments written from the workbook (by the user or the agent)
  app.post('/api/workbook/comments', wrap(async (req) => {
    const b = z.object({ scenario: z.string(), sheet: z.string(), cell: z.string(), row_key: z.string().nullable(), body: z.string().min(1).max(1200), author: z.string().optional(), author_role: z.string().optional() }).parse(req.body);
    const id = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const author = b.author ?? user(req);
    await db()(`INSERT INTO planner.cell_comment (comment_id, scenario_id, sheet, cell, row_key, author, author_role, body) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, b.scenario, b.sheet, b.cell, b.row_key, author, b.author_role ?? 'Finance', b.body]);
    return { comment_id: id, author, created_at: new Date().toISOString() };
  }));
}
