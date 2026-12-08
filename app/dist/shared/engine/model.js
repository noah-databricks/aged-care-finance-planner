//#region shared/engine/model.ts
const SUPPLEMENT_PD = 60.5;
const PPE_PER_BED = 65e4;
const BUILDING_SHARE = .4;
const RES_DRIVERS = [
	"occupancy_pct",
	"anacc_rate_pd",
	"bdf_rate_pd",
	"dap_share_pct",
	"dap_rate_pd",
	"addl_services_pd",
	"care_minutes_prd",
	"wage_rate_ph",
	"oncost_pct",
	"agency_share_pct",
	"agency_premium_pct",
	"catering_pd",
	"property_fixed_pm",
	"rad_share_pct",
	"avg_rad",
	"resident_turnover_pct_pm",
	"debtor_days",
	"creditor_days",
	"capex_pm"
];
const GROUP_DRIVERS = [
	"admin_fixed_pm",
	"loan_repay_pm",
	"interest_rate_pct"
];
/** App-only driver (not in the SQL model): extra employed FTE in that month. Affects guardrails only. */
const EXTRA_DRIVERS = ["hired_fte"];
const ALL_DRIVERS = [
	...RES_DRIVERS,
	...GROUP_DRIVERS,
	...EXTRA_DRIVERS
];
const isGroupDriver = (d) => GROUP_DRIVERS.includes(d);
const PL_ACCOUNTS = [
	"REV_ANACC",
	"REV_BDF",
	"REV_DAP",
	"REV_ADDL",
	"REV_OTHER",
	"EXP_CARE_WAGES",
	"EXP_AGENCY",
	"EXP_CATERING",
	"EXP_PROPERTY",
	"EXP_ADMIN",
	"DEP",
	"INT"
];
const key = (month, home) => `${month}|${home}`;
function resolveDrivers(boot, state, scenarioId) {
	const sc = state.scenarios.find((s) => s.scenario_id === scenarioId);
	const chain = [{
		id: scenarioId,
		lvl: 0
	}];
	if (sc?.base_scenario_id && sc.base_scenario_id !== scenarioId && sc.base_scenario_id !== "BASE") chain.push({
		id: sc.base_scenario_id,
		lvl: 1
	});
	if (scenarioId !== "BASE") chain.push({
		id: "BASE",
		lvl: 2
	});
	const lvlOf = new Map(chain.map((c) => [c.id, c.lvl]));
	const best = /* @__PURE__ */ new Map();
	const horizon = boot.months.filter((m) => !m.isActual).map((m) => m.month);
	const homes = boot.residences.map((r) => r.id);
	for (const i of state.driverInputs) {
		const lvl = lvlOf.get(i.scenario_id);
		if (lvl === void 0 || i.value === null || i.value === void 0 || Number.isNaN(i.value)) continue;
		if (isGroupDriver(i.driver_id) && i.residence_id !== "ALL") continue;
		const prio = lvl * 4 + (i.month ? 0 : 2) + (i.residence_id === "ALL" ? 1 : 0);
		const ms = i.month ? [i.month] : horizon;
		const hs = i.residence_id === "ALL" ? homes : [i.residence_id];
		for (const m of ms) for (const h of hs) {
			const k = `${m}|${h}|${i.driver_id}`;
			const cur = best.get(k);
			const at = i.updated_at ?? "";
			if (!cur || prio < cur.prio || prio === cur.prio && at > cur.at) best.set(k, {
				prio,
				at,
				value: Number(i.value)
			});
		}
	}
	const out = /* @__PURE__ */ new Map();
	for (const p of boot.planBase) {
		const d = {};
		const ov = /* @__PURE__ */ new Set();
		for (const id of ALL_DRIVERS) {
			const b = best.get(`${p.month}|${p.residence_id}|${id}`);
			const baseVal = id === "hired_fte" ? 0 : Number(p[id]);
			d[id] = b ? b.value : baseVal;
			if (b) ov.add(id);
		}
		out.set(key(p.month, p.residence_id), {
			drivers: d,
			overridden: ov,
			plan: p
		});
	}
	return out;
}
function lineAdjustments(boot, state, scenarioId) {
	const totalBeds = boot.residences.reduce((a, r) => a + r.beds, 0);
	const out = /* @__PURE__ */ new Map();
	for (const i of state.lineInputs) {
		if (i.scenario_id !== scenarioId || i.amount === null || !PL_ACCOUNTS.includes(i.account_id)) continue;
		const homes = i.residence_id === "ALL" ? boot.residences : boot.residences.filter((r) => r.id === i.residence_id);
		for (const r of homes) {
			const k = key(i.month, r.id);
			const share = i.residence_id === "ALL" ? r.beds / totalBeds : 1;
			const cur = out.get(k) ?? {};
			const a = i.account_id;
			cur[a] = (cur[a] ?? 0) + Number(i.amount) * share;
			out.set(k, cur);
		}
	}
	return out;
}
function plLines(d, p, cumCapex, loanOpen) {
	const obd = p.beds * d.occupancy_pct / 100 * p.days;
	const careHours = obd * d.care_minutes_prd / 60;
	const emp = d.wage_rate_ph * (1 + d.oncost_pct / 100);
	return {
		obd,
		careHours,
		emp,
		REV_ANACC: obd * d.anacc_rate_pd,
		REV_BDF: obd * d.bdf_rate_pd,
		REV_DAP: obd * d.dap_share_pct / 100 * d.dap_rate_pd,
		REV_ADDL: obd * d.addl_services_pd,
		REV_OTHER: obd * Math.max(0, 100 - d.rad_share_pct - d.dap_share_pct) / 100 * SUPPLEMENT_PD * Math.pow(1.025, p.fy_year - 2024),
		EXP_CARE_WAGES: careHours * emp,
		EXP_AGENCY: careHours * d.agency_share_pct / 100 * emp * d.agency_premium_pct / 100,
		EXP_CATERING: obd * d.catering_pd,
		EXP_PROPERTY: d.property_fixed_pm,
		EXP_ADMIN: d.admin_fixed_pm * p.bed_share,
		DEP: p.beds * PPE_PER_BED * BUILDING_SHARE / 360 + cumCapex / 120,
		INT: loanOpen * d.interest_rate_pct / 100 / 12
	};
}
function calcHorizon(boot, resolved, adj) {
	const horizon = boot.months.filter((m) => !m.isActual);
	const rows = [];
	for (const st of boot.state) {
		const h = st.residence_id;
		let cumCapexH = 0, cumRepayH = 0, cumNpbt = 0, cumDep = 0;
		let residentsLag = st.residents_prev, recLag = st.rec_prev, payLag = st.pay_prev, radLag = st.rad_prev;
		for (const m of horizon) {
			const r = resolved.get(key(m.month, h));
			if (!r) continue;
			const d = r.drivers, p = r.plan;
			const repay = d.loan_repay_pm * p.bed_share;
			const k = Math.min(d.resident_turnover_pct_pm, 99) / 100;
			cumCapexH += d.capex_pm;
			cumRepayH += repay;
			const cumCapex = st.cum_capex_prev + cumCapexH;
			const loanOpen = st.loan_prev - cumRepayH + repay;
			const L = plLines(d, p, cumCapex, loanOpen);
			const a = adj.get(key(m.month, h)) ?? {};
			const v = (acct) => L[acct] + (a[acct] ?? 0);
			const rev_anacc = v("REV_ANACC"), rev_bdf = v("REV_BDF"), rev_dap = v("REV_DAP"), rev_addl = v("REV_ADDL"), rev_other = v("REV_OTHER");
			const exp_care_wages = v("EXP_CARE_WAGES"), exp_agency = v("EXP_AGENCY"), exp_catering = v("EXP_CATERING"), exp_property = v("EXP_PROPERTY"), exp_admin = v("EXP_ADMIN");
			const dep = v("DEP"), intr = v("INT");
			const revenue = rev_anacc + rev_bdf + rev_dap + rev_addl + rev_other;
			const ebitda = revenue - (exp_care_wages + exp_agency + exp_catering + exp_property + exp_admin);
			const npbt = ebitda - dep - intr;
			const rec = revenue / p.days * d.debtor_days;
			const pay = (exp_agency + exp_catering + exp_property + exp_admin) / p.days * d.creditor_days;
			const residents = p.beds * d.occupancy_pct / 100;
			const radIn = Math.max(0, residentsLag * k + residents - residentsLag) * d.rad_share_pct / 100 * d.avg_rad;
			const rad = (1 - k) * radLag + radIn;
			cumNpbt += npbt;
			cumDep += dep;
			const cash = st.cash_prev + cumNpbt + cumDep - (rec - st.rec_prev) + (pay - st.pay_prev) + (rad - st.rad_prev) - cumCapexH - cumRepayH;
			const cfOperating = npbt + dep - (rec - recLag) + (pay - payLag);
			const cfRadNet = rad - radLag;
			const cfNet = cfOperating + cfRadNet - d.capex_pm - repay;
			rows.push({
				month: m.month,
				residence_id: h,
				beds: p.beds,
				days: p.days,
				occupancy_pct: d.occupancy_pct,
				obd: L.obd,
				residents,
				care_hours: L.careHours,
				rev_anacc,
				rev_bdf,
				rev_dap,
				rev_addl,
				rev_other,
				exp_care_wages,
				exp_agency,
				exp_catering,
				exp_property,
				exp_admin,
				dep,
				intr,
				revenue,
				ebitda,
				npbt,
				cash,
				rec,
				ppe: st.ppe_prev + cumCapexH - cumDep,
				rad,
				pay,
				loan: loanOpen - repay,
				equity: st.equity_prev + cumNpbt,
				cash_opening: cash - cfNet,
				cf_operating: cfOperating,
				cf_rad_net: cfRadNet,
				rad_in: radIn,
				rad_out: cfRadNet - radIn,
				cf_capex: -d.capex_pm,
				cf_loan_repay: -repay,
				cf_net: cfNet,
				cum_capex: cumCapex
			});
			residentsLag = residents;
			recLag = rec;
			payLag = pay;
			radLag = rad;
		}
	}
	return rows;
}
function careChecks(boot, resolved) {
	const g = new Map(boot.guardrailHomes.map((x) => [x.residence_id, x]));
	const { fte_hours_pm, capacity_slack_pct } = boot.guardrailParams;
	const out = [];
	for (const r of resolved.values()) {
		const p = r.plan, d = r.drivers, gh = g.get(p.residence_id);
		if (!gh) continue;
		const obd = p.beds * d.occupancy_pct / 100 * p.days;
		const H = obd * d.care_minutes_prd / 60;
		const s = Math.min(d.agency_share_pct, 99) / 100;
		const E = p.beds * Number(p.occupancy_pct) / 100 * p.days * Number(p.care_minutes_prd) / 60 * (1 - Number(p.agency_share_pct) / 100) * (1 + capacity_slack_pct / 100) + (d.hired_fte ?? 0) * fte_hours_pm;
		const delivered = Math.min(H, E / (1 - s));
		const minutes = obd > 0 ? delivered * 60 / obd : 0;
		const rn = minutes * gh.rn_share_pct / 100;
		const needMinutes = Math.max(gh.care_min_target, gh.rn_min_target / (gh.rn_share_pct / 100));
		const needHours = Math.max(needMinutes, d.care_minutes_prd) * obd / 60;
		const shortfall = Math.max(0, needHours * (1 - s) - E);
		out.push({
			month: p.month,
			residence_id: p.residence_id,
			required_hours: H,
			capacity_hours: E,
			delivered_hours: delivered,
			minutes,
			rn_minutes: rn,
			target: gh.care_min_target,
			rn_target: gh.rn_min_target,
			breach: minutes < gh.care_min_target - 1e-9 || rn < gh.rn_min_target - 1e-9,
			shortfall_fte: minutes < gh.care_min_target - 1e-9 || rn < gh.rn_min_target - 1e-9 ? shortfall / fte_hours_pm : 0
		});
	}
	return out.sort((a, b) => (a.month + a.residence_id).localeCompare(b.month + b.residence_id));
}
function liquidityChecks(boot, rows) {
	const by = /* @__PURE__ */ new Map();
	for (const r of rows) {
		const c = by.get(r.month) ?? {
			cash: 0,
			rad: 0
		};
		c.cash += r.cash;
		c.rad += r.rad;
		by.set(r.month, c);
	}
	const pct = boot.guardrailParams.liquidity_floor_pct_rad / 100;
	return [...by.entries()].sort().map(([month, c]) => {
		const floor = c.rad * pct;
		return {
			month,
			cash: c.cash,
			rad: c.rad,
			floor,
			headroom: c.cash - floor,
			breach: c.cash < floor
		};
	});
}
function runScenario(boot, state, scenarioId) {
	const resolved = resolveDrivers(boot, state, scenarioId);
	const horizon = calcHorizon(boot, resolved, lineAdjustments(boot, state, scenarioId));
	const all = [...boot.actual, ...horizon];
	return {
		scenarioId,
		resolved,
		horizon,
		all,
		care: careChecks(boot, resolved),
		liquidity: liquidityChecks(boot, all.filter((r) => !isActualMonth(boot, r.month)))
	};
}
const isActualMonth = (boot, month) => boot.months.find((m) => m.month === month)?.isActual ?? false;
/** Apply in-memory overrides on top of a plan state (used for optimistic edits, goal seek and the planner). */
function withOverrides(state, extra, extraLines = []) {
	const stamp = "9999-12-31T00:00:00Z";
	const keyOf = (i) => `${i.scenario_id}|${i.residence_id}|${i.month ?? ""}|${i.driver_id}`;
	const lineKey = (i) => `${i.scenario_id}|${i.residence_id}|${i.month}|${i.account_id}`;
	const ex = new Map(extra.map((i) => [keyOf(i), {
		...i,
		updated_at: stamp
	}]));
	const exL = new Map(extraLines.map((i) => [lineKey(i), i]));
	return {
		scenarios: state.scenarios,
		driverInputs: [...state.driverInputs.filter((i) => !ex.has(keyOf(i))), ...ex.values()],
		lineInputs: [...state.lineInputs.filter((i) => !exL.has(lineKey(i))), ...exL.values()]
	};
}

//#endregion
export { runScenario, withOverrides };