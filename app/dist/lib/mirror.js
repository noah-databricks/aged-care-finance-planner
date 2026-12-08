import { FQ, runSql, sqlNum, sqlStr } from "./sql.js";
import { db } from "./store.js";

//#region server/lib/mirror.ts
const timers = /* @__PURE__ */ new Map();
const status = /* @__PURE__ */ new Map();
const mirrorStatus = (id) => status.get(id) ?? null;
function scheduleMirror(scenarioId, delayMs = 1500) {
	clearTimeout(timers.get(scenarioId));
	status.set(scenarioId, {
		state: "pending",
		at: (/* @__PURE__ */ new Date()).toISOString()
	});
	timers.set(scenarioId, setTimeout(() => {
		mirror(scenarioId);
	}, delayMs));
}
async function mirror(scenarioId) {
	const q = db();
	try {
		const [s, d, l] = await Promise.all([
			q(`SELECT * FROM planner.scenario WHERE scenario_id=$1`, [scenarioId]),
			q(`SELECT residence_id, to_char(month,'YYYY-MM-DD') AS month, driver_id, value, updated_by, updated_at FROM planner.driver_input WHERE scenario_id=$1 AND driver_id <> 'hired_fte'`, [scenarioId]),
			q(`SELECT residence_id, to_char(month,'YYYY-MM-DD') AS month, account_id, amount, note, updated_by, updated_at FROM planner.line_input WHERE scenario_id=$1`, [scenarioId])
		]);
		const sc = s.rows[0];
		const id = sqlStr(scenarioId);
		if (!sc) await runSql(`DELETE FROM ${FQ}.scenario WHERE scenario_id=${id}`);
		else await runSql(`MERGE INTO ${FQ}.scenario t USING (SELECT ${id} AS scenario_id, ${sqlStr(String(sc.scenario_name))} AS scenario_name,
          ${sqlStr(sc.base_scenario_id ?? null)} AS base_scenario_id, ${sqlStr(sc.description ?? null)} AS description,
          ${sqlStr(String(sc.created_by ?? "app"))} AS who) s ON t.scenario_id = s.scenario_id
        WHEN MATCHED THEN UPDATE SET scenario_name=s.scenario_name, base_scenario_id=s.base_scenario_id, description=s.description, updated_by=s.who, updated_at=current_timestamp()
        WHEN NOT MATCHED THEN INSERT (scenario_id, scenario_name, base_scenario_id, description, created_by, created_at, updated_by, updated_at, locked)
          VALUES (s.scenario_id, s.scenario_name, s.base_scenario_id, s.description, s.who, current_timestamp(), s.who, current_timestamp(), false)`);
		await runSql(`DELETE FROM ${FQ}.scenario_driver_input WHERE scenario_id=${id}`);
		const dv = d.rows.map((r) => `(${id}, ${sqlStr(String(r.residence_id))}, ${r.month ? `DATE'${r.month}'` : "NULL"}, ${sqlStr(String(r.driver_id))}, ${sqlNum(Number(r.value))}, ${sqlStr(String(r.updated_by ?? "app"))}, current_timestamp())`);
		for (let i = 0; i < dv.length; i += 1e3) await runSql(`INSERT INTO ${FQ}.scenario_driver_input VALUES ${dv.slice(i, i + 1e3).join(",\n")}`);
		await runSql(`DELETE FROM ${FQ}.budget_line_input WHERE scenario_id=${id}`);
		const lv = l.rows.map((r) => `(${id}, ${sqlStr(String(r.residence_id))}, DATE'${r.month}', ${sqlStr(String(r.account_id))}, ${sqlNum(Number(r.amount))}, ${sqlStr(r.note ?? null)}, ${sqlStr(String(r.updated_by ?? "app"))}, current_timestamp())`);
		if (lv.length) await runSql(`INSERT INTO ${FQ}.budget_line_input VALUES ${lv.join(",\n")}`);
		status.set(scenarioId, {
			state: "synced",
			at: (/* @__PURE__ */ new Date()).toISOString()
		});
		console.log(`[mirror] ${scenarioId}: ${dv.length} driver rows, ${lv.length} line rows -> Delta`);
	} catch (e) {
		status.set(scenarioId, {
			state: "error",
			at: (/* @__PURE__ */ new Date()).toISOString(),
			error: e.message.slice(0, 300)
		});
		console.error(`[mirror] ${scenarioId} failed:`, e.message);
	}
}

//#endregion
export { mirrorStatus, scheduleMirror };