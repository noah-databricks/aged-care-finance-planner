import { getExecutionContext } from '@databricks/appkit';
// Thin wrapper over the serving plugin (Claude via the workspace endpoint). JSON-only prompts with a
// deterministic fallback, so a model hiccup never blocks the workflow and never changes a number.
type Invoke = (body: Record<string, unknown>) => Promise<unknown>;
let invoke: Invoke | null = null;
export function initLlm(fn: Invoke) { invoke = fn; }

const STYLE = `Write in plain Australian English for a CFO of an aged-care group. Short sentences. No em dashes. No hype.
Never invent numbers: use only the figures given in FACTS, exactly as formatted there.
In prose, write a bracketed negative like (A$503K) as "A$503K below" or "down A$503K", never with brackets, and never write "up +".`;

export async function llmJson<T>(system: string, user: string, fallback: () => T, maxTokens = 900): Promise<{ value: T; source: 'ai' | 'fallback'; ms: number }> {
  const t0 = Date.now();
  if (!invoke) return { value: fallback(), source: 'fallback', ms: 0 };
  try {
    const raw = (await invoke({
      messages: [{ role: 'system', content: `${STYLE}\n${system}\nReturn ONLY valid JSON, no prose, no code fences.` }, { role: 'user', content: user }],
      max_tokens: Math.max(2500, maxTokens * 3),
    })) as { ok?: boolean; data?: unknown; message?: string; status?: number };
    if (raw && raw.ok === false) throw new Error(`serving ${raw.status ?? ''}: ${raw.message ?? 'failed'}`);
    const resp = ((raw && 'data' in raw ? raw.data : raw) ?? {}) as { choices?: { message?: { content?: string | { type: string; text?: string }[] } }[] };
    const c = resp?.choices?.[0]?.message?.content;
    const text = Array.isArray(c) ? c.filter((p) => p.type === 'text' || p.type === undefined).map((p) => p.text ?? '').join('') : String(c ?? '');
    const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    if (!json) console.warn('[llm] no JSON in reply:', JSON.stringify(resp).slice(0, 400));
    return { value: JSON.parse(json) as T, source: 'ai', ms: Date.now() - t0 };
  } catch (e) {
    console.warn('[llm] falling back:', (e as Error).message.slice(0, 200), (e as Error).stack?.split('\n').slice(1, 4).join(' | '));
    return { value: fallback(), source: 'fallback', ms: Date.now() - t0 };
  }
}

/** Numbers in `text` (A$ amounts, percentages, plain numbers) that are not among the allowed fact strings. */
export function unverifiedNumbers(text: string, allowed: string[]): string[] {
  const norm = (s: string) => s.replace(/[\s,]/g, '').replace(/\.+$/, '').replace(/^\(|\)$/g, '').replace(/\.+$/, '').replace(/^-/, '').toLowerCase();
  const ok = new Set(allowed.flatMap((a) => (a.match(/[A$(-]*\d[\d,.]*[KMk%]?\)?/g) ?? []).map(norm)));
  const found = text.match(/[A$(-]*\d[\d,.]*[KMk%]?\)?/g) ?? [];
  return found.map(norm).filter((n) => n.length > 0 && !/^20\d\d$/.test(n) && !/^(fy)?\d{2}$/.test(n) && !ok.has(n));
}

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface ChatOut { text: string; tool_calls: ToolCall[]; finish_reason: string; usage?: Record<string, number> }
/** One chat-completions call with tools. Reasoning blocks are dropped (the endpoint accepts history without them). */
// Called through the workspace client rather than the serving plugin: the plugin strips request keys that its
// generated schema doesn't list (it drops `tools` in local dev).
export async function chat(body: Record<string, unknown>): Promise<ChatOut> {
  const name = process.env.DATABRICKS_SERVING_ENDPOINT_NAME ?? 'databricks-claude-sonnet-5-5';
  const client = getExecutionContext().client as unknown as { apiClient: { request: (o: Record<string, unknown>) => Promise<unknown> } };
  const resp = (await client.apiClient.request({ path: `/serving-endpoints/${name}/invocations`, method: 'POST', headers: new Headers({ 'Content-Type': 'application/json' }), payload: body, raw: false })) as { choices?: { finish_reason?: string; message?: { content?: string | { type: string; text?: string }[]; tool_calls?: ToolCall[] } }[]; usage?: Record<string, number> };
  const ch = resp.choices?.[0];
  const c = ch?.message?.content;
  const text = Array.isArray(c) ? c.filter((p) => p.type === 'text' || p.type === undefined).map((p) => p.text ?? '').join('') : String(c ?? '');
  return { text, tool_calls: ch?.message?.tool_calls ?? [], finish_reason: ch?.finish_reason ?? '', usage: resp.usage };
}
