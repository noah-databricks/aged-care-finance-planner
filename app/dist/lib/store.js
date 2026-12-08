//#region server/lib/store.ts
let q;
let pool;
function initStore(lakebase) {
	q = lakebase.query;
	pool = lakebase.pool;
}
const db = () => q;
const iso = (v) => v instanceof Date ? v.toISOString() : v === null || v === void 0 ? null : String(v);
const day = (v) => v instanceof Date ? v.toISOString().slice(0, 10) : v === null || v === void 0 ? null : String(v).slice(0, 10);
async function getPlanState() {
	const [s, d, l] = await Promise.all([
		q(`SELECT scenario_id, scenario_name, base_scenario_id, description, status, updated_by, updated_at, submitted_by, submitted_at, approved_by, approved_at FROM planner.scenario ORDER BY created_at, scenario_id`),
		q(`SELECT scenario_id, residence_id, to_char(month, 'YYYY-MM-DD') AS month, driver_id, value, updated_by, updated_at FROM planner.driver_input`),
		q(`SELECT scenario_id, residence_id, to_char(month, 'YYYY-MM-DD') AS month, account_id, amount, note, updated_by, updated_at FROM planner.line_input`)
	]);
	return {
		scenarios: s.rows.map((r) => ({
			...r,
			updated_at: iso(r.updated_at)
		})),
		driverInputs: d.rows.map((r) => ({
			scenario_id: String(r.scenario_id),
			residence_id: String(r.residence_id),
			month: day(r.month),
			driver_id: String(r.driver_id),
			value: Number(r.value),
			updated_by: r.updated_by,
			updated_at: iso(r.updated_at)
		})),
		lineInputs: l.rows.map((r) => ({
			scenario_id: String(r.scenario_id),
			residence_id: String(r.residence_id),
			month: day(r.month),
			account_id: String(r.account_id),
			amount: Number(r.amount),
			note: r.note ?? null
		}))
	};
}
async function tx(fn) {
	const c = await pool.connect();
	try {
		await c.query("BEGIN");
		const out = await fn(c);
		await c.query("COMMIT");
		return out;
	} catch (e) {
		await c.query("ROLLBACK").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}
/** Upsert driver and line inputs (value null = remove the override) and append to the audit trail. */
async function saveInputs(user, scenarioId, drivers, lines) {
	return tx(async (c) => {
		for (const i of drivers) {
			const old = await c.query(`SELECT value FROM planner.driver_input WHERE scenario_id=$1 AND residence_id=$2 AND COALESCE(month,'1900-01-01')=COALESCE($3::date,'1900-01-01') AND driver_id=$4`, [
				scenarioId,
				i.residence_id,
				i.month,
				i.driver_id
			]);
			if (i.value === null || i.value === void 0 || Number.isNaN(i.value)) await c.query(`DELETE FROM planner.driver_input WHERE scenario_id=$1 AND residence_id=$2 AND COALESCE(month,'1900-01-01')=COALESCE($3::date,'1900-01-01') AND driver_id=$4`, [
				scenarioId,
				i.residence_id,
				i.month,
				i.driver_id
			]);
			else await c.query(`INSERT INTO planner.driver_input (scenario_id, residence_id, month, driver_id, value, updated_by, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,now())
           ON CONFLICT (scenario_id, residence_id, COALESCE(month,'1900-01-01'::date), driver_id)
           DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`, [
				scenarioId,
				i.residence_id,
				i.month,
				i.driver_id,
				i.value,
				user
			]);
			await c.query(`INSERT INTO planner.input_audit (scenario_id, table_name, key_json, old_value, new_value, changed_by) VALUES ($1,'driver_input',$2,$3,$4,$5)`, [
				scenarioId,
				JSON.stringify({
					residence_id: i.residence_id,
					month: i.month,
					driver_id: i.driver_id
				}),
				old.rows[0] ? String(old.rows[0].value) : null,
				i.value === null ? null : String(i.value),
				user
			]);
		}
		for (const l of lines) {
			const old = await c.query(`SELECT amount FROM planner.line_input WHERE scenario_id=$1 AND residence_id=$2 AND month=$3 AND account_id=$4`, [
				scenarioId,
				l.residence_id,
				l.month,
				l.account_id
			]);
			if (l.amount === null || l.amount === void 0 || Number.isNaN(l.amount)) await c.query(`DELETE FROM planner.line_input WHERE scenario_id=$1 AND residence_id=$2 AND month=$3 AND account_id=$4`, [
				scenarioId,
				l.residence_id,
				l.month,
				l.account_id
			]);
			else await c.query(`INSERT INTO planner.line_input (scenario_id, residence_id, month, account_id, amount, note, updated_by, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,now())
           ON CONFLICT (scenario_id, residence_id, month, account_id) DO UPDATE SET amount=EXCLUDED.amount, note=EXCLUDED.note, updated_by=EXCLUDED.updated_by, updated_at=now()`, [
				scenarioId,
				l.residence_id,
				l.month,
				l.account_id,
				l.amount,
				l.note ?? null,
				user
			]);
			await c.query(`INSERT INTO planner.input_audit (scenario_id, table_name, key_json, old_value, new_value, changed_by) VALUES ($1,'line_input',$2,$3,$4,$5)`, [
				scenarioId,
				JSON.stringify({
					residence_id: l.residence_id,
					month: l.month,
					account_id: l.account_id,
					note: l.note ?? null
				}),
				old.rows[0] ? String(old.rows[0].amount) : null,
				l.amount === null ? null : String(l.amount),
				user
			]);
		}
		await c.query(`UPDATE planner.scenario SET updated_by=$2, updated_at=now() WHERE scenario_id=$1`, [scenarioId, user]);
	});
}
async function createScenario(user, name, baseId, copyFrom, description) {
	const id = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 24) + "_" + Date.now().toString(36).toUpperCase();
	return tx(async (c) => {
		await c.query(`INSERT INTO planner.scenario (scenario_id, scenario_name, base_scenario_id, description, status, created_by, created_at, updated_by, updated_at)
                   VALUES ($1,$2,$3,$4,'Draft',$5,now(),$5,now())`, [
			id,
			name,
			baseId,
			description,
			user
		]);
		if (copyFrom) {
			await c.query(`INSERT INTO planner.driver_input (scenario_id, residence_id, month, driver_id, value, updated_by, updated_at)
                     SELECT $1, residence_id, month, driver_id, value, $3, now() FROM planner.driver_input WHERE scenario_id=$2`, [
				id,
				copyFrom,
				user
			]);
			await c.query(`INSERT INTO planner.line_input (scenario_id, residence_id, month, account_id, amount, note, updated_by, updated_at)
                     SELECT $1, residence_id, month, account_id, amount, note, $3, now() FROM planner.line_input WHERE scenario_id=$2`, [
				id,
				copyFrom,
				user
			]);
		}
		await c.query(`INSERT INTO planner.input_audit (scenario_id, table_name, key_json, old_value, new_value, changed_by) VALUES ($1,'scenario',$2,NULL,$3,$4)`, [
			id,
			JSON.stringify({
				action: "create",
				base: baseId,
				copy_from: copyFrom
			}),
			name,
			user
		]);
		return id;
	});
}
async function setStatus(user, scenarioId, status) {
	const col = status === "Submitted" ? ", submitted_by=$3, submitted_at=now()" : status === "Approved" ? ", approved_by=$3, approved_at=now()" : "";
	const old = await q(`SELECT status FROM planner.scenario WHERE scenario_id=$1`, [scenarioId]);
	await q(`UPDATE planner.scenario SET status=$2, updated_by=$3, updated_at=now()${col} WHERE scenario_id=$1`, [
		scenarioId,
		status,
		user
	]);
	await q(`INSERT INTO planner.input_audit (scenario_id, table_name, key_json, old_value, new_value, changed_by) VALUES ($1,'scenario',$2,$3,$4,$5)`, [
		scenarioId,
		JSON.stringify({ action: "status" }),
		old.rows[0]?.status ?? null,
		status,
		user
	]);
}
async function getAudit(scenarioId, limit = 200) {
	return (await q(`SELECT event_id, scenario_id, table_name, key_json, old_value, new_value, changed_by, changed_at FROM planner.input_audit
                     ${scenarioId ? "WHERE scenario_id=$1" : ""} ORDER BY changed_at DESC LIMIT ${Number(limit)}`, scenarioId ? [scenarioId] : [])).rows.map((x) => ({
		...x,
		changed_at: iso(x.changed_at)
	}));
}
/** The working draft everyone edits; Base stays the approved plan. Created once. */
async function ensureWorkingScenario() {
	if ((await q(`SELECT 1 FROM planner.scenario WHERE scenario_id='REFORECAST'`)).rows.length) return false;
	await q(`INSERT INTO planner.scenario (scenario_id, scenario_name, base_scenario_id, description, status, created_by, created_at, updated_by, updated_at)
           VALUES ('REFORECAST','November reforecast','BASE','Working reforecast after the October close. Starts from Base.','Draft','seed',now(),'seed',now())`);
	return true;
}

//#endregion
export { createScenario, db, ensureWorkingScenario, getAudit, getPlanState, initStore, saveInputs, setStatus };