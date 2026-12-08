import { runScenario, withOverrides } from "./model.js";

//#region shared/engine/solve.ts
/** Driver inputs that apply lever value x on top of what the scenario currently resolves to. */
function leverInputs(base, scenarioId, lever, x) {
	return lever.months.map((m) => {
		const cur = base.resolved.get(`${m}|${lever.home}`).drivers[lever.driver] ?? 0;
		let v = lever.mode === "delta" ? cur + x : x;
		if (lever.driver === "occupancy_pct") v = Math.min(99.5, v);
		if (lever.driver.endsWith("_pct") || lever.driver === "hired_fte") v = Math.max(0, v);
		return {
			scenario_id: scenarioId,
			residence_id: lever.home,
			month: m,
			driver_id: lever.driver,
			value: round(v, 4)
		};
	});
}
const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;
const ebitdaFor = (months, home) => (run) => {
	const ms = new Set(months);
	return run.all.filter((r) => ms.has(r.month) && (!home || r.residence_id === home)).reduce((a, r) => a + r.ebitda, 0);
};
function evaluate(p, inputs, base) {
	const run = runScenario(p.boot, withOverrides(p.state, inputs), p.scenarioId);
	const gain = ebitdaFor(p.goalMonths, p.home)(run) - base;
	const g = p.boot.guardrailHomes.find((x) => x.residence_id === p.home);
	const care = run.care.filter((c) => c.residence_id === p.home && p.months.includes(c.month));
	const ch = p.constraints.minCareHeadroom ?? 0, rh = p.constraints.minRnHeadroom ?? 0;
	const breachMonths = care.filter((c) => c.minutes < c.target + ch - 1e-9 || c.rn_minutes < c.rn_target + rh - 1e-9).map((c) => c.month);
	return {
		gain,
		run,
		breachMonths,
		liq: Math.min(...run.liquidity.map((l) => l.headroom)),
		care: {
			minMinutes: Math.min(...care.map((c) => c.minutes)),
			minRn: Math.min(...care.map((c) => c.rn_minutes)),
			target: g?.care_min_target ?? 0,
			rnTarget: g?.rn_min_target ?? 0,
			breachMonths
		}
	};
}
function planOptions(p0) {
	const run0 = runScenario(p0.boot, p0.state, p0.scenarioId);
	const g0 = p0.boot.guardrailHomes.find((x) => x.residence_id === p0.home);
	let capNote;
	const cons = { ...p0.constraints };
	if (g0) {
		const planned = Math.min(...p0.months.map((m) => run0.resolved.get(`${m}|${p0.home}`).drivers.care_minutes_prd));
		const rnMax = planned * g0.rn_share_pct / 100 - g0.rn_min_target, careMax = planned - g0.care_min_target;
		if ((cons.minRnHeadroom ?? 0) > rnMax) {
			cons.minRnHeadroom = Math.max(0, rnMax - .05);
			capNote = `RN minutes can sit at most ${rnMax.toFixed(2)} above target with ${planned} planned care minutes, so the plan keeps them as high as that allows.`;
		}
		if ((cons.minCareHeadroom ?? 0) > careMax) {
			cons.minCareHeadroom = Math.max(0, careMax - .05);
			capNote = `Care minutes can sit at most ${careMax.toFixed(1)} above target with ${planned} planned, so the plan keeps them as high as that allows.`;
		}
	}
	const opts = planOptionsInner({
		...p0,
		constraints: cons
	});
	return capNote ? opts.map((o) => ({
		...o,
		note: [capNote, o.note].filter(Boolean).join(" ")
	})) : opts;
}
function planOptionsInner(p) {
	const c = p.constraints;
	const months = p.months.filter((m) => !c.startMonth || m >= c.startMonth);
	const baseRun = runScenario(p.boot, p.state, p.scenarioId);
	const base = ebitdaFor(p.goalMonths, p.home)(baseRun);
	const from = months[0];
	const maxFte = c.maxHiredFte ?? 20;
	const agencyNow = Math.min(...months.map((m) => baseRun.resolved.get(`${m}|${p.home}`).drivers.agency_share_pct));
	const agencyFloor = c.agencyFloorPct ?? 2;
	const maxCut = Math.max(0, agencyNow - agencyFloor);
	const agency = (x, extra = []) => [...extra, ...leverInputs(baseRun, p.scenarioId, {
		driver: "agency_share_pct",
		home: p.home,
		months,
		mode: "delta"
	}, -x)];
	const hires = (n) => months.map((m) => ({
		scenario_id: p.scenarioId,
		residence_id: p.home,
		month: m,
		driver_id: "hired_fte",
		value: round(n, 2)
	}));
	const occ = (x) => leverInputs(baseRun, p.scenarioId, {
		driver: "occupancy_pct",
		home: p.home,
		months,
		mode: "delta"
	}, x);
	const pack = (id, label, inputs, levers, note) => {
		const e = evaluate(p, inputs, base);
		return {
			id,
			label,
			levers,
			inputs,
			ebitdaGain: e.gain,
			closesPct: p.gap > 0 ? Math.min(100, e.gain / p.gap * 100) : 0,
			feasible: e.breachMonths.length === 0 && e.liq >= 0,
			care: e.care,
			liquidityMinHeadroom: e.liq,
			note
		};
	};
	let lo = 0, hi = maxCut;
	if (evaluate(p, agency(hi), base).breachMonths.length > 0) for (let i = 0; i < 30; i++) {
		const mid = (lo + hi) / 2;
		if (evaluate(p, agency(mid), base).breachMonths.length === 0) lo = mid;
		else hi = mid;
	}
	else lo = hi;
	let cutA = lo;
	if (evaluate(p, agency(cutA), base).gain > p.gap) {
		let x0 = 0, x1 = cutA;
		for (let i = 0; i < 25; i++) {
			const mid = (x0 + x1) / 2;
			if (evaluate(p, agency(mid), base).gain >= p.gap) x1 = mid;
			else x0 = mid;
		}
		cutA = x1;
	}
	const optA = pack("A", "Cut agency within current staffing", agency(cutA), [{
		driver: "agency_share_pct",
		home: p.home,
		value: -cutA,
		from,
		mode: "delta"
	}], cutA < maxCut - .05 && evaluate(p, agency(cutA), base).gain < p.gap - 1 ? "Limited by care minutes: deeper cuts need more employed staff." : void 0);
	let optB = null;
	for (let n = .5; n <= maxFte + 1e-9; n += .5) {
		let a = 0, b = maxCut;
		if (evaluate(p, agency(b, hires(n)), base).breachMonths.length > 0) for (let i = 0; i < 25; i++) {
			const mid = (a + b) / 2;
			if (evaluate(p, agency(mid, hires(n)), base).breachMonths.length === 0) a = mid;
			else b = mid;
		}
		else a = b;
		if (evaluate(p, agency(a, hires(n)), base).gain >= p.gap) {
			let x0 = 0, x1 = a;
			for (let i = 0; i < 25; i++) {
				const mid = (x0 + x1) / 2;
				if (evaluate(p, agency(mid, hires(n)), base).gain >= p.gap) x1 = mid;
				else x0 = mid;
			}
			optB = pack("B", "Recruit and cut agency", agency(x1, hires(n)), [{
				driver: "hired_fte",
				home: p.home,
				value: n,
				from,
				mode: "absolute"
			}, {
				driver: "agency_share_pct",
				home: p.home,
				value: -x1,
				from,
				mode: "delta"
			}]);
			break;
		}
		if (n + .5 > maxFte + 1e-9) optB = pack("B", "Recruit and cut agency", agency(a, hires(n)), [{
			driver: "hired_fte",
			home: p.home,
			value: n,
			from,
			mode: "absolute"
		}, {
			driver: "agency_share_pct",
			home: p.home,
			value: -a,
			from,
			mode: "delta"
		}], `Hiring capped at ${maxFte} FTE, so this closes only part of the gap.`);
	}
	let optC = null;
	if (!c.keepOccupancy) {
		let x0 = 0, x1 = 8;
		const withHires = (x) => {
			for (let n = 0; n <= maxFte + 1e-9; n += .5) {
				const inp = [...occ(x), ...hires(n)];
				if (evaluate(p, inp, base).breachMonths.length === 0) return {
					inp,
					n
				};
			}
			return {
				inp: [...occ(x), ...hires(maxFte)],
				n: maxFte
			};
		};
		if (evaluate(p, withHires(x1).inp, base).gain >= p.gap) for (let i = 0; i < 25; i++) {
			const mid = (x0 + x1) / 2;
			if (evaluate(p, withHires(mid).inp, base).gain >= p.gap) x1 = mid;
			else x0 = mid;
		}
		const w = withHires(x1);
		optC = pack("C", "Win back occupancy", w.inp, [{
			driver: "occupancy_pct",
			home: p.home,
			value: x1,
			from,
			mode: "delta"
		}, {
			driver: "hired_fte",
			home: p.home,
			value: w.n,
			from,
			mode: "absolute"
		}]);
	}
	return [
		optA,
		optB && !(optA.closesPct >= 99.9 && optA.feasible && optB.ebitdaGain <= optA.ebitdaGain + 1) ? optB : null,
		optC
	].filter((o) => !!o);
}

//#endregion
export { ebitdaFor, planOptions };