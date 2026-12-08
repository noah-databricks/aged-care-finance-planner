// Direct Statement Execution (service principal) for the server: bootstrap loads, agent reads and the
// Delta mirror writes. Bypasses the analytics plugin cache on purpose (DML and fresh reads).
import { getExecutionContext } from '@databricks/appkit';

export const FQ = process.env.PLANNER_SCHEMA_FQN ?? '';
const NUMERIC = new Set(['DOUBLE', 'FLOAT', 'DECIMAL', 'INT', 'LONG', 'SHORT', 'BYTE']);

export type Row = Record<string, string | number | boolean | null>;
export interface SqlParam { name: string; value: string | null; type?: string }

export async function runSql(statement: string, parameters: SqlParam[] = []): Promise<Row[]> {
  const w = getExecutionContext().client;
  const warehouse_id = process.env.DATABRICKS_WAREHOUSE_ID ?? '';
  let resp = await w.statementExecution.executeStatement({
    statement, warehouse_id, wait_timeout: '50s', on_wait_timeout: 'CONTINUE',
    parameters: parameters.map((p) => ({ name: p.name, value: p.value ?? undefined, type: p.type })),
  });
  const started = Date.now();
  while (resp.status?.state === 'PENDING' || resp.status?.state === 'RUNNING') {
    if (Date.now() - started > 120_000) throw new Error('statement timed out');
    await new Promise((r) => setTimeout(r, 500));
    resp = await w.statementExecution.getStatement({ statement_id: resp.statement_id! });
  }
  if (resp.status?.state !== 'SUCCEEDED') throw new Error(resp.status?.error?.message ?? `statement ${resp.status?.state}`);
  const cols = resp.manifest?.schema?.columns ?? [];
  const rows: unknown[][] = [...(resp.result?.data_array ?? [])];
  let next = resp.result?.next_chunk_index;
  while (next !== undefined && next !== null) {
    const chunk = await w.statementExecution.getStatementResultChunkN({ statement_id: resp.statement_id!, chunk_index: next });
    rows.push(...(chunk.data_array ?? []));
    next = chunk.next_chunk_index;
  }
  return rows.map((r) => {
    const o: Row = {};
    cols.forEach((c, i) => {
      const v = r[i] as string | null;
      const t = String(c.type_name ?? '');
      o[c.name!] = v === null || v === undefined ? null : NUMERIC.has(t) ? Number(v) : t === 'BOOLEAN' ? v === 'true' : v;
    });
    return o;
  });
}

export const sqlStr = (v: string | null | undefined) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
export const sqlNum = (v: number | null | undefined) => (v === null || v === undefined || Number.isNaN(v) ? 'NULL' : String(Number(v)));
