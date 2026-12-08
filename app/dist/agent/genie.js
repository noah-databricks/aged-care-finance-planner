import { money } from "../shared/engine/format.js";
import { getExecutionContext } from "@databricks/appkit";

//#region server/agent/genie.ts
async function call(path, body) {
	const client = getExecutionContext().client;
	const headers = new Headers({
		"Content-Type": "application/json",
		Accept: "application/json"
	});
	await client.config.authenticate(headers);
	const host = await client.config.getHost();
	const r = await fetch(new URL(path, host), {
		method: body ? "POST" : "GET",
		headers,
		body: body ? JSON.stringify(body) : void 0
	});
	const text = await r.text();
	if (!r.ok) throw new Error(`Genie ${r.status}: ${text.slice(0, 300)}`);
	return JSON.parse(text);
}
const get = (path) => call(path);
async function askGenie(question) {
	const space = process.env.DATABRICKS_GENIE_SPACE_ID;
	if (!space) throw new Error("No Genie space configured");
	const start = await call(`/api/2.0/genie/spaces/${space}/start-conversation`, { content: question });
	const base = `/api/2.0/genie/spaces/${space}/conversations/${start.conversation_id}/messages/${start.message_id}`;
	let msg = {};
	for (let i = 0, t0 = Date.now(); Date.now() - t0 < 9e4; i++) {
		await new Promise((r) => setTimeout(r, i < 4 ? 1500 : 2500));
		msg = await get(base);
		if ([
			"COMPLETED",
			"FAILED",
			"CANCELLED",
			"QUERY_RESULT_EXPIRED"
		].includes(String(msg.status))) break;
	}
	if (msg.status !== "COMPLETED") throw new Error(`Genie did not answer (${String(msg.status ?? "timeout")})`);
	const atts = msg.attachments ?? [];
	const text = atts.map((a) => a.text?.content).filter(Boolean).join("\n\n");
	const q = atts.find((a) => a.query);
	let columns = [], rows = [];
	if (q) {
		const res = await get(`${base}/attachments/${q.attachment_id}/query-result`);
		const cols = res.statement_response?.manifest?.schema?.columns ?? [];
		columns = cols.map((c) => c.name);
		const numeric = cols.map((c) => [
			"DOUBLE",
			"DECIMAL",
			"FLOAT",
			"LONG",
			"INT"
		].includes(c.type_name));
		const isRatio = cols.map((c) => /pct|percent|rate|share|occupancy|ratio|minutes|days|count|fte|beds/i.test(c.name));
		rows = (res.statement_response?.result?.data_array ?? []).slice(0, 30).map((r) => r.map((v, j) => v !== null && numeric[j] && !isRatio[j] && Math.abs(Number(v)) >= 1e3 ? `${v} (${money(Number(v))}, ${money(Number(v), { compact: false })})` : v));
	}
	return {
		question,
		answer: text || "Genie returned no text.",
		sql: q?.query?.query,
		columns,
		rows,
		source: "Genie space over the governed Ridgeline tables"
	};
}

//#endregion
export { askGenie };