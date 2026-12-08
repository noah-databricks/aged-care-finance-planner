import { getExecutionContext } from "@databricks/appkit";

//#region server/lib/sql.ts
const FQ = process.env.PLANNER_SCHEMA_FQN ?? "";
const NUMERIC = new Set([
	"DOUBLE",
	"FLOAT",
	"DECIMAL",
	"INT",
	"LONG",
	"SHORT",
	"BYTE"
]);
async function runSql(statement, parameters = []) {
	const w = getExecutionContext().client;
	const warehouse_id = process.env.DATABRICKS_WAREHOUSE_ID ?? "";
	let resp = await w.statementExecution.executeStatement({
		statement,
		warehouse_id,
		wait_timeout: "50s",
		on_wait_timeout: "CONTINUE",
		parameters: parameters.map((p) => ({
			name: p.name,
			value: p.value ?? void 0,
			type: p.type
		}))
	});
	const started = Date.now();
	while (resp.status?.state === "PENDING" || resp.status?.state === "RUNNING") {
		if (Date.now() - started > 12e4) throw new Error("statement timed out");
		await new Promise((r) => setTimeout(r, 500));
		resp = await w.statementExecution.getStatement({ statement_id: resp.statement_id });
	}
	if (resp.status?.state !== "SUCCEEDED") throw new Error(resp.status?.error?.message ?? `statement ${resp.status?.state}`);
	const cols = resp.manifest?.schema?.columns ?? [];
	const rows = [...resp.result?.data_array ?? []];
	let next = resp.result?.next_chunk_index;
	while (next !== void 0 && next !== null) {
		const chunk = await w.statementExecution.getStatementResultChunkN({
			statement_id: resp.statement_id,
			chunk_index: next
		});
		rows.push(...chunk.data_array ?? []);
		next = chunk.next_chunk_index;
	}
	return rows.map((r) => {
		const o = {};
		cols.forEach((c, i) => {
			const v = r[i];
			const t = String(c.type_name ?? "");
			o[c.name] = v === null || v === void 0 ? null : NUMERIC.has(t) ? Number(v) : t === "BOOLEAN" ? v === "true" : v;
		});
		return o;
	});
}
const sqlStr = (v) => v === null || v === void 0 ? "NULL" : `'${String(v).replace(/'/g, "''")}'`;
const sqlNum = (v) => v === null || v === void 0 || Number.isNaN(v) ? "NULL" : String(Number(v));

//#endregion
export { FQ, runSql, sqlNum, sqlStr };