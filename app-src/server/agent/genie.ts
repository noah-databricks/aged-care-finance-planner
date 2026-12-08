// Genie as an agent tool: ask the governed Ridgeline Genie space a question, wait for the answer, and return
// the text, the SQL it ran and the rows. Runs as the app's service principal against the space's tables.
import { getExecutionContext } from '@databricks/appkit';
import { money } from '../../shared/engine/format';

// Plain fetch with the SDK's credentials: the SDK's request() hides HTTP errors when called without a context.
async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const client = getExecutionContext().client as unknown as { config: { authenticate: (h: Headers) => Promise<void>; getHost: () => Promise<URL> } };
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json' });
  await client.config.authenticate(headers);
  const host = await client.config.getHost();
  const r = await fetch(new URL(path, host), { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`Genie ${r.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as Record<string, unknown>;
}
const get = (path: string) => call(path);

interface Att { attachment_id: string; text?: { content: string }; query?: { query: string; description?: string }; suggested_questions?: unknown }

export async function askGenie(question: string) {
  const space = process.env.DATABRICKS_GENIE_SPACE_ID; if (!space) throw new Error('No Genie space configured');
  const start = await call(`/api/2.0/genie/spaces/${space}/start-conversation`, { content: question }) as unknown as { conversation_id: string; message_id: string };
  const base = `/api/2.0/genie/spaces/${space}/conversations/${start.conversation_id}/messages/${start.message_id}`;
  let msg: Record<string, unknown> = {};
  for (let i = 0, t0 = Date.now(); Date.now() - t0 < 90_000; i++) {
    await new Promise((r) => setTimeout(r, i < 4 ? 1500 : 2500));
    msg = await get(base);
    if (['COMPLETED', 'FAILED', 'CANCELLED', 'QUERY_RESULT_EXPIRED'].includes(String(msg.status))) break;
  }
  if (msg.status !== 'COMPLETED') throw new Error(`Genie did not answer (${String(msg.status ?? 'timeout')})`);
  const atts = (msg.attachments ?? []) as Att[];
  const text = atts.map((a) => a.text?.content).filter(Boolean).join('\n\n');
  const q = atts.find((a) => a.query);
  let columns: string[] = [], rows: (string | null)[][] = [];
  if (q) {
    const res = await get(`${base}/attachments/${q.attachment_id}/query-result`) as { statement_response?: { manifest?: { schema?: { columns?: { name: string; type_name: string }[] } }; result?: { data_array?: (string | null)[][] } } };
    const cols = res.statement_response?.manifest?.schema?.columns ?? [];
    columns = cols.map((c) => c.name);
    const numeric = cols.map((c) => ['DOUBLE', 'DECIMAL', 'FLOAT', 'LONG', 'INT'].includes(c.type_name));
    const isRatio = cols.map((c) => /pct|percent|rate|share|occupancy|ratio|minutes|days|count|fte|beds/i.test(c.name));
    rows = (res.statement_response?.result?.data_array ?? []).slice(0, 30).map((r) => r.map((v, j) => (v !== null && numeric[j] && !isRatio[j] && Math.abs(Number(v)) >= 1000 ? `${v} (${money(Number(v))}, ${money(Number(v), { compact: false })})` : v)));
  }
  return { question, answer: text || 'Genie returned no text.', sql: q?.query?.query, columns, rows, source: 'Genie space over the governed Ridgeline tables' };
}
