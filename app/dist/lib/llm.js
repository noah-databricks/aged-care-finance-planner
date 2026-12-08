import { getExecutionContext } from "@databricks/appkit";

//#region server/lib/llm.ts
let invoke = null;
function initLlm(fn) {
	invoke = fn;
}
const STYLE = `Write in plain Australian English for a CFO of an aged-care group. Short sentences. No em dashes. No hype.
Never invent numbers: use only the figures given in FACTS, exactly as formatted there.
In prose, write a bracketed negative like (A$503K) as "A$503K below" or "down A$503K", never with brackets, and never write "up +".`;
async function llmJson(system, user, fallback, maxTokens = 900) {
	const t0 = Date.now();
	if (!invoke) return {
		value: fallback(),
		source: "fallback",
		ms: 0
	};
	try {
		const raw = await invoke({
			messages: [{
				role: "system",
				content: `${STYLE}\n${system}\nReturn ONLY valid JSON, no prose, no code fences.`
			}, {
				role: "user",
				content: user
			}],
			max_tokens: Math.max(2500, maxTokens * 3)
		});
		if (raw && raw.ok === false) throw new Error(`serving ${raw.status ?? ""}: ${raw.message ?? "failed"}`);
		const resp = (raw && "data" in raw ? raw.data : raw) ?? {};
		const c = resp?.choices?.[0]?.message?.content;
		const text = Array.isArray(c) ? c.filter((p) => p.type === "text" || p.type === void 0).map((p) => p.text ?? "").join("") : String(c ?? "");
		const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
		if (!json) console.warn("[llm] no JSON in reply:", JSON.stringify(resp).slice(0, 400));
		return {
			value: JSON.parse(json),
			source: "ai",
			ms: Date.now() - t0
		};
	} catch (e) {
		console.warn("[llm] falling back:", e.message.slice(0, 200), e.stack?.split("\n").slice(1, 4).join(" | "));
		return {
			value: fallback(),
			source: "fallback",
			ms: Date.now() - t0
		};
	}
}
/** Numbers in `text` (A$ amounts, percentages, plain numbers) that are not among the allowed fact strings. */
function unverifiedNumbers(text, allowed) {
	const norm = (s) => s.replace(/[\s,]/g, "").replace(/\.+$/, "").replace(/^\(|\)$/g, "").replace(/\.+$/, "").replace(/^-/, "").toLowerCase();
	const ok = new Set(allowed.flatMap((a) => (a.match(/[A$(-]*\d[\d,.]*[KMk%]?\)?/g) ?? []).map(norm)));
	return (text.match(/[A$(-]*\d[\d,.]*[KMk%]?\)?/g) ?? []).map(norm).filter((n) => n.length > 0 && !/^20\d\d$/.test(n) && !/^(fy)?\d{2}$/.test(n) && !ok.has(n));
}
/** One chat-completions call with tools. Reasoning blocks are dropped (the endpoint accepts history without them). */
async function chat(body) {
	const name = process.env.DATABRICKS_SERVING_ENDPOINT_NAME ?? "databricks-claude-sonnet-5-5";
	const resp = await getExecutionContext().client.apiClient.request({
		path: `/serving-endpoints/${name}/invocations`,
		method: "POST",
		headers: new Headers({ "Content-Type": "application/json" }),
		payload: body,
		raw: false
	});
	const ch = resp.choices?.[0];
	const c = ch?.message?.content;
	return {
		text: Array.isArray(c) ? c.filter((p) => p.type === "text" || p.type === void 0).map((p) => p.text ?? "").join("") : String(c ?? ""),
		tool_calls: ch?.message?.tool_calls ?? [],
		finish_reason: ch?.finish_reason ?? "",
		usage: resp.usage
	};
}

//#endregion
export { chat, initLlm, llmJson, unverifiedNumbers };