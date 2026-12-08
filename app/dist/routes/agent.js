import { chat, unverifiedNumbers } from "../lib/llm.js";
import { db } from "../lib/store.js";
import { leadingIndicators } from "../agent/signals.js";
import { askGenie } from "../agent/genie.js";
import { systemPrompt, toolsFor } from "../agent/prompt.js";
import { z } from "zod";

//#region server/routes/agent.ts
const user = (req) => String(req.headers["x-forwarded-email"] ?? req.headers["x-forwarded-preferred-username"] ?? process.env.DEV_USER_EMAIL ?? "local.dev@ridgeline.example");
const wrap = (fn) => async (req, res) => {
	try {
		const out = await fn(req, res);
		if (!res.headersSent) res.json(out === void 0 ? { ok: true } : out);
	} catch (e) {
		console.error(`[agent] ${req.method} ${req.path}:`, e);
		if (!res.headersSent) res.status(500).json({ error: e.message });
	}
};
const Msg = z.object({
	role: z.enum([
		"user",
		"assistant",
		"tool"
	]),
	content: z.string().nullable().default(""),
	tool_calls: z.array(z.object({
		id: z.string(),
		type: z.literal("function").default("function"),
		function: z.object({
			name: z.string(),
			arguments: z.string()
		})
	})).optional(),
	tool_call_id: z.string().optional()
});
/** Figures in a reply that appear in no tool result or user message (cell links and small counts ignored). */
function unverified(text, messages) {
	const allowed = messages.filter((m) => m.role !== "assistant").map((m) => m.content ?? "");
	const prose = text.replace(/\]\((?:cell:)?[a-z]+![^)]*\)/gi, "]").replace(/\b[A-Q]\d{1,3}(:[A-Q]\d{1,3})?\b/g, "");
	return [...new Set(unverifiedNumbers(prose, allowed).filter((n) => !/^\d+$/.test(n) || Number(n) > 12))];
}
function dropSentences(text, bad) {
	const norm = (s) => s.replace(/[\s,]/g, "").replace(/\.+$/, "").replace(/^\(|\)$/g, "").replace(/\.+$/, "").replace(/^-/, "").toLowerCase();
	const ok = (s) => !(s.match(/[A$(-]*\d[\d,.]*[KMk%]?\)?/g) ?? []).some((n) => bad.includes(norm(n)));
	return text.split("\n").map((line) => {
		const m = line.match(/^(\s*(?:[-*•]|\d+\.)\s+)?(.*)$/);
		const kept = m[2].split(/(?<=[.!?])\s+/).filter(ok).join(" ");
		return kept ? `${m[1] ?? ""}${kept}` : m[2] ? null : "";
	}).filter((l) => l !== null).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
function registerAgent(app) {
	app.post("/api/agent/step", wrap(async (req) => {
		const b = z.object({
			mode: z.enum([
				"suggest",
				"edit",
				"view"
			]).default("suggest"),
			messages: z.array(Msg).min(1).max(200)
		}).parse(req.body);
		const t0 = Date.now();
		const sys = {
			role: "system",
			content: systemPrompt(b.mode)
		};
		const body = (messages) => ({
			messages: [sys, ...messages.map((m) => m.role === "assistant" && !m.tool_calls?.length ? {
				role: m.role,
				content: m.content ?? ""
			} : m)],
			tools: toolsFor(b.mode),
			max_tokens: 6e3
		});
		let out = await chat(body(b.messages));
		let checked = "ok";
		let flagged = [];
		if (!out.tool_calls.length && out.text) {
			const bad = unverified(out.text, b.messages);
			if (bad.length) {
				console.warn("[agent] unverified figures, retrying:", bad.join(", "));
				out = await chat(body([
					...b.messages,
					{
						role: "assistant",
						content: out.text
					},
					{
						role: "user",
						content: `Check before this reaches the user: these figures are not in any tool result or the context: ${bad.join(", ")}. Rewrite the reply using only figures that tools returned, exactly as formatted, or call a tool to get them. Reply with the rewritten answer only.`
					}
				]));
				checked = "retried";
				flagged = bad;
				if (!out.tool_calls.length) {
					const still = unverified(out.text, b.messages);
					if (still.length) {
						console.warn("[agent] still unverified, trimming:", still.join(", "));
						flagged = still;
						out = {
							...out,
							text: dropSentences(out.text, still) || "I could not verify those figures against the model, so I have left them out."
						};
						checked = "trimmed";
					}
				}
			}
		}
		return {
			text: out.text,
			tool_calls: out.tool_calls,
			finish_reason: out.finish_reason,
			usage: out.usage,
			ms: Date.now() - t0,
			checked,
			flagged
		};
	}));
	app.post("/api/agent/genie", wrap(async (req) => askGenie(z.object({ question: z.string().min(3).max(500) }).parse(req.body).question)));
	app.get("/api/agent/signals", wrap(async (req) => leadingIndicators(String(req.query.home ?? "CRP").toUpperCase())));
	app.get("/api/agent/threads", wrap(async (req) => {
		return (await db()(`SELECT thread_id, title, created_by, updated_at FROM planner.agent_thread WHERE scenario_id = $1 ORDER BY updated_at DESC LIMIT 30`, [String(req.query.scenario ?? "REFORECAST")])).rows;
	}));
	app.get("/api/agent/threads/:id", wrap(async (req) => {
		return (await db()(`SELECT thread_id, title, messages, updated_at FROM planner.agent_thread WHERE thread_id = $1`, [String(req.params.id)])).rows[0] ?? null;
	}));
	app.put("/api/agent/threads/:id", wrap(async (req) => {
		const b = z.object({
			scenario: z.string(),
			title: z.string().max(200),
			messages: z.any()
		}).parse(req.body);
		await db()(`INSERT INTO planner.agent_thread (thread_id, scenario_id, title, messages, created_by, updated_at) VALUES ($1,$2,$3,$4,$5,now())
                ON CONFLICT (thread_id) DO UPDATE SET title = EXCLUDED.title, messages = EXCLUDED.messages, updated_at = now()`, [
			String(req.params.id),
			b.scenario,
			b.title,
			JSON.stringify(b.messages),
			user(req)
		]);
		return { ok: true };
	}));
	app.post("/api/workbook/comments", wrap(async (req) => {
		const b = z.object({
			scenario: z.string(),
			sheet: z.string(),
			cell: z.string(),
			row_key: z.string().nullable(),
			body: z.string().min(1).max(1200),
			author: z.string().optional(),
			author_role: z.string().optional()
		}).parse(req.body);
		const id = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
		const author = b.author ?? user(req);
		await db()(`INSERT INTO planner.cell_comment (comment_id, scenario_id, sheet, cell, row_key, author, author_role, body) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
			id,
			b.scenario,
			b.sheet,
			b.cell,
			b.row_key,
			author,
			b.author_role ?? "Finance",
			b.body
		]);
		return {
			comment_id: id,
			author,
			created_at: (/* @__PURE__ */ new Date()).toISOString()
		};
	}));
}

//#endregion
export { registerAgent };