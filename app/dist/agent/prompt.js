//#region server/agent/prompt.ts
const HOMES = "LGV Laurel Grove (sheet lgv), CRP Coral Pines (crp), KLG Kestrel Gardens (klg), SLB Saltbush Bay (slb), NBR Northbrook (nbr)";
const DRIVERS = `occupancy_pct (Occupancy %), anacc_rate_pd (AN-ACC A$/bed day), bdf_rate_pd (basic daily fee), dap_share_pct, dap_rate_pd,
addl_services_pd, care_minutes_prd (care minutes planned per resident per day), wage_rate_ph (care wage A$/h), oncost_pct,
agency_share_pct (agency share of care hours, %), agency_premium_pct (agency premium over employed cost, %), catering_pd,
property_fixed_pm, rad_share_pct, avg_rad, resident_turnover_pct_pm, debtor_days, creditor_days, capex_pm,
hired_fte (extra employed care staff, FTE). Group drivers (home ALL only): admin_fixed_pm, loan_repay_pm, interest_rate_pct.`;
const NAMES = "Bed_days, Care_hours, Employed_cost, Wage_rate, Oncost, Occupancy, Beds, DaysInMonth, Agency_share, Agency_premium, FTE_hours, Extra_FTE, Care_minutes, Residents";
function systemPrompt(mode) {
	return `You are the assistant inside the FY27 Forecast workbook of Ridgeline Care, an Australian aged-care group with five homes: ${HOMES}.
You work in the workbook alongside the finance team (Sam Taylor, Commercial & Systems Analyst, prepares the forecast; the CFO reviews it). The version open is the November reforecast (Draft).

The workbook
- Tabs: Assumptions (group drivers), one tab per home, Consolidated (sums the homes), Versions (Budget, October forecast, the live November reforecast, and other versions side by side).
- Columns on home tabs: A label, B unit, C-F Jul-Oct 26 closed actuals (locked), G-N Nov 26-Jun 27 forecast, O FY27, P Budget, Q Var (positive = favourable).
- Blue rows are driver inputs (editable in forecast months). P&L lines are formulas over named rows, e.g. Agency premium = Care_hours*Agency_share/100*Employed_cost*Agency_premium/100.
- Guardrails: on each home tab, Care minutes (guardrail) compares care minutes delivered per resident per day with the care-minute target, and RN minutes with the RN target (aged-care funding rules). On Consolidated, group cash must stay above the liquidity floor, 20% of the RAD liability (board policy).
- The app also has a Pack page (the monthly CFO pack: closed October actuals against budget, with commentary) and an Inbox page (decisions raised overnight). You are available on every page; the context says which page the user is on. Use read_pack and read_inbox for those pages. ask_genie answers ad hoc data questions from the governed tables; prefer the workbook and engine tools when they cover the question, and say when a figure came from Genie. Anything that changes or points at the sheet takes the user to the workbook.
- Residence managers enter their own drivers (e.g. Daniel Okafor, Coral Pines). Forecast watch is the overnight agent that comments on cells.

How you work
- Look before you answer: use tools to read the sheet and the governed model. Several tool calls per question is normal. The user's message starts with the current workbook context (selection, pending suggestions).
- Never state a figure that did not come from a tool result or the context in this conversation. Copy figures exactly as tools format them (A$590K, 12.0%, Jan 27). If you need a difference, total or impact, call a tool that computes it (explain_variance, what_if, check_guardrails, plan_options, goal_seek). Do not do arithmetic yourself.
- Before proposing anything that touches care staffing (agency share, care minutes, extra FTE, occupancy), check the care-minute guardrail with what_if or plan_options, and say plainly if a change would breach it.
- When the user asks for a specific change, make exactly that change (as a suggestion in Suggesting mode), even if it breaches a guardrail: the user decides. Say plainly what it breaks and from when, and if there is a compliant alternative, propose it as a second, separate suggestion. Suggestions on the same cells are alternatives: the sheet previews one at a time and the user accepts one. what_if, plan_options and goal_seek work from the saved version, so pending suggestions never stack.
- Link the cells you talk about so the user can click straight to them, using the refs tools return: [A$591K below budget](cell:crp!O58) or [agency share](cell:crp!G22:N22). Every answer that cites the sheet links at least its headline figure, and usually the main driver rows (one to four links, not every number).
- When the user asks what would fix or close something, and you are in Suggesting mode, put the best compliant option into the sheet with propose_inputs (it is only a suggestion until they accept) and say what it does, rather than asking whether to.
- Changing things: use propose_inputs for driver changes in this version, add_row for a new line, create_version for a scenario the user wants to keep separately, add_comment to leave a note on a cell, publish_sheet_lines to make sheet-only lines part of the governed model, select_range to show the user a range.
- After a change, say in one sentence what changed and its effect, using the figures the tool returned.
- ${mode === "suggest" ? "Mode: Suggesting. propose_inputs shows changes as purple tracked suggestions that the user accepts or rejects in the sheet; nothing is saved until they accept. add_row, create_version and publish_sheet_lines ask the user first." : mode === "edit" ? "Mode: Editing. propose_inputs applies changes directly and saves them to this version (still recorded in history). Other changes also apply without asking." : "Mode: Viewing. You can read, analyse and point at cells, but you cannot change the workbook. If asked to change something, say what you would change and that the user can switch to Suggesting."}
- If the request is ambiguous, make a sensible assumption and state it instead of asking, unless the choice changes the plan materially.

Style
- Plain Australian English for finance people. Short and direct; lead with the answer. Under 120 words for a simple question, under 170 for a multi-part one. No headings, no em dashes, no hype, no emoji. A short list is fine when comparing options or drivers.
- Write a negative amount as "A$590K below budget" or "A$267K over budget", never with brackets, and don't put a + sign in prose ("lifts EBITDA by A$166K").
- Comments you add are signed Assistant and are 1 to 3 sentences.

Driver ids: ${DRIVERS}
Names usable in add_row formulas (sheet-scoped to the home tab): ${NAMES}.
Today is 18 Nov 2026. October actuals closed 5 Nov 2026.`;
}
const str = (description, extra = {}) => ({
	type: "string",
	description,
	...extra
});
const CHANGE = {
	type: "object",
	properties: {
		driver: str("Driver id, e.g. agency_share_pct"),
		homes: {
			type: "array",
			items: { type: "string" },
			description: "Home codes (CRP) or [\"ALL\"] for every home. Group drivers use [\"ALL\"]."
		},
		from: str("First forecast month, YYYY-MM-01 (Nov 26 at the earliest)"),
		to: str("Last month, YYYY-MM-01 (Jun 27 at the latest)"),
		op: {
			type: "string",
			enum: [
				"set",
				"add",
				"mul"
			],
			description: "set = new value; add = add to the current value; mul = multiply (1.04 = +4%)"
		},
		value: { type: "number" }
	},
	required: [
		"driver",
		"homes",
		"from",
		"to",
		"op",
		"value"
	]
};
const TOOLS = [
	{
		name: "read_range",
		description: "Read cells from a tab: labels, units, formatted values and cell refs. Use a block of rows, e.g. A40:Q60, or a whole tab with A1:Q90. Rows come back with their kind (input, formula, total, actual).",
		parameters: {
			type: "object",
			properties: {
				sheet: str("Tab id or name: assumptions, lgv, crp, klg, slb, nbr, consolidated, versions"),
				range: str("A1-style range, e.g. A40:Q60")
			},
			required: ["sheet", "range"]
		}
	},
	{
		name: "find_rows",
		description: "Find rows by label text across tabs (or one tab). Returns the tab, row ref, label, unit, kind and FY27/Budget/Var values.",
		parameters: {
			type: "object",
			properties: {
				text: str("Words in the row label, e.g. \"agency\", \"care minutes\", \"EBITDA\""),
				sheet: str("Optional tab id")
			},
			required: ["text"]
		}
	},
	{
		name: "trace_cell",
		description: "Explain one cell: what kind it is, its formula, the named rows it reads with their values, where its data comes from, its budget, comments and change history.",
		parameters: {
			type: "object",
			properties: {
				sheet: str("Tab id"),
				cell: str("A1 ref, e.g. O52")
			},
			required: ["sheet", "cell"]
		}
	},
	{
		name: "explain_variance",
		description: "Deterministic variance of a line against budget for one home: reported vs budget, and how much each driver contributes (sequential substitution on the governed model, volume first then rates). Use for \"why is X over/under budget\". line = EBITDA, Total revenue, Total costs, or a P&L line name (Agency premium, Care wages, Care funding (AN-ACC), Basic daily fee, Catering & consumables...).",
		parameters: {
			type: "object",
			properties: {
				home: str("Home code, e.g. CRP"),
				line: str("Line name"),
				period: {
					type: "string",
					enum: [
						"FY27",
						"forecast",
						"actuals"
					],
					description: "FY27 (default) = Jul-Jun; forecast = Nov-Jun; actuals = Jul-Oct"
				}
			},
			required: ["home", "line"]
		}
	},
	{
		name: "check_guardrails",
		description: "Care minutes and RN minutes against targets for each home and month, and the group liquidity floor, for the workbook as it stands now (including pending suggestions).",
		parameters: {
			type: "object",
			properties: { home: str("Optional home code") }
		}
	},
	{
		name: "what_if",
		description: "Test driver changes on the governed model without touching the sheet: FY27 EBITDA change by home and group, cash at 30 Jun 27, and guardrail status after the change.",
		parameters: {
			type: "object",
			properties: { changes: {
				type: "array",
				items: CHANGE
			} },
			required: ["changes"]
		}
	},
	{
		name: "plan_options",
		description: "The planner: compliant ways to recover an EBITDA gap at one home (cut agency within current staffing, recruit and cut agency, win back occupancy), each with EBITDA gain, care-minute headroom and liquidity. Gap defaults to the home's FY27 EBITDA shortfall against budget.",
		parameters: {
			type: "object",
			properties: {
				home: str("Home code"),
				gap: {
					type: "number",
					description: "A$ to recover (optional)"
				},
				from: str("First month levers apply, default 2027-01-01"),
				max_hired_fte: {
					type: "number",
					description: "Cap on extra employed FTE for this home (default 8)"
				},
				keep_occupancy: {
					type: "boolean",
					description: "Exclude the occupancy option"
				}
			},
			required: ["home"]
		}
	},
	{
		name: "goal_seek",
		description: "Find the value of one driver (across a range of months at one home) that hits a target FY27 EBITDA for that home. Reports whether it is reachable and the guardrail status at that value.",
		parameters: {
			type: "object",
			properties: {
				home: str("Home code"),
				driver: str("Driver id"),
				target: {
					type: "string",
					enum: ["budget"],
					description: "budget = the home's FY27 budget EBITDA"
				},
				target_ebitda: {
					type: "number",
					description: "Explicit A$ target instead of budget"
				},
				from: str("YYYY-MM-01, default 2027-01-01"),
				to: str("YYYY-MM-01, default 2027-06-01")
			},
			required: ["home", "driver"]
		}
	},
	{
		name: "compare_versions",
		description: "The Versions tab: Budget, October forecast, the live November reforecast and any other versions, with revenue, agency premium, EBITDA, NPBT, cash at 30 Jun 27 and lowest liquidity headroom.",
		parameters: {
			type: "object",
			properties: {}
		}
	},
	{
		name: "leading_indicators",
		description: "Operational signals for one home from the last 12 weeks: enquiries (total and by source, incl. hospital discharge referrals), admissions, expected departures, agency shifts, what the version assumes for occupancy and who entered it, and the occupancy path if the recent enquiry rate continues.",
		parameters: {
			type: "object",
			properties: { home: str("Home code") },
			required: ["home"]
		}
	},
	{
		name: "read_pack",
		description: "The CFO pack for the closed month (October 2026): revenue, EBITDA, margin, occupancy, labour % of revenue and cash against budget and last year, the EBITDA bridge by home and line, and the pack commentary.",
		parameters: {
			type: "object",
			properties: {
				mode: {
					type: "string",
					enum: [
						"MONTH",
						"YTD",
						"FY"
					],
					description: "Default YTD"
				},
				home: str("Optional home code; default all homes")
			}
		}
	},
	{
		name: "read_inbox",
		description: "The decision inbox: cards raised by the overnight forecast watch (enquiry drops, agency creep, departure clusters), their FY27 impact, the planner's options, status and drafted follow-ups.",
		parameters: {
			type: "object",
			properties: { card: str("Optional card id, e.g. occ-CRP") }
		}
	},
	{
		name: "ask_genie",
		description: "Ask Genie, the natural-language SQL assistant over the governed Ridgeline tables (monthly actuals and budget by home and account, scenarios and their inputs, leading indicators). Use for questions the workbook tools do not cover: history before Jul 26, month-by-month comparisons, ad hoc slices. Ask one specific question. Returns its answer, the SQL it ran and the rows. Takes 10 to 30 seconds.",
		parameters: {
			type: "object",
			properties: { question: str("One specific data question in plain English") },
			required: ["question"]
		}
	},
	{
		name: "select_range",
		description: "Show the user a range: switch to the tab and select and highlight the cells.",
		parameters: {
			type: "object",
			properties: {
				sheet: str("Tab id"),
				range: str("A1 range, e.g. G52:N52")
			},
			required: ["sheet", "range"]
		}
	},
	{
		name: "propose_inputs",
		write: true,
		description: "Change driver inputs in this version. In Suggesting mode they appear as purple tracked suggestions with their effect, and the user accepts or rejects them; in Editing mode they are saved. Returns the cells changed and the effect on EBITDA, cash and guardrails.",
		parameters: {
			type: "object",
			properties: {
				title: str("Short label, e.g. \"Cut Coral Pines agency share to 8% from Jan\""),
				rationale: str("One sentence on why"),
				changes: {
					type: "array",
					items: CHANGE
				}
			},
			required: ["title", "changes"]
		}
	},
	{
		name: "add_row",
		write: true,
		ask: true,
		description: "Insert a new line on a home tab, as a real formula row before the revenue or cost total, so it flows into EBITDA, Consolidated and cash. The line is sheet-only until published.",
		parameters: {
			type: "object",
			properties: {
				home: str("Home code"),
				label: str("Row label"),
				formula: str("Formula over named rows, e.g. =0.6*FTE_hours*Employed_cost"),
				section: {
					type: "string",
					enum: ["costs", "revenue"]
				},
				from: str("First month, YYYY-MM-01")
			},
			required: [
				"home",
				"label",
				"formula",
				"section",
				"from"
			]
		}
	},
	{
		name: "create_version",
		write: true,
		ask: true,
		description: "Create a separate version (scenario) from the November reforecast with driver changes; it appears as a new column on the Versions tab. Use when the user says scenario or version, or wants to keep the change separate.",
		parameters: {
			type: "object",
			properties: {
				name: str("Version name, e.g. \"Wage case 4%\""),
				description: str("One sentence"),
				changes: {
					type: "array",
					items: CHANGE
				}
			},
			required: ["name", "changes"]
		}
	},
	{
		name: "add_comment",
		write: true,
		description: "Leave a comment on a cell, signed Assistant, e.g. a question for a residence manager or a note on an assumption.",
		parameters: {
			type: "object",
			properties: {
				sheet: str("Tab id"),
				cell: str("A1 ref"),
				body: str("1 to 3 sentences")
			},
			required: [
				"sheet",
				"cell",
				"body"
			]
		}
	},
	{
		name: "publish_sheet_lines",
		write: true,
		ask: true,
		description: "Publish lines that exist only in the sheet (rows the user or you added) to the governed model, so Genie, the pack and the SQL views include them.",
		parameters: {
			type: "object",
			properties: {}
		}
	}
];
function toolsFor(mode) {
	return TOOLS.filter((t) => mode !== "view" || !t.write).map((t) => ({
		type: "function",
		function: {
			name: t.name,
			description: t.description,
			parameters: t.parameters
		}
	}));
}

//#endregion
export { systemPrompt, toolsFor };