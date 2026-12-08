//#region shared/engine/analysis.ts
const PL_LINES = [
	{
		id: "REV_ANACC",
		name: "Care funding (AN-ACC)",
		kind: "rev",
		col: "rev_anacc"
	},
	{
		id: "REV_BDF",
		name: "Basic daily fee",
		kind: "rev",
		col: "rev_bdf"
	},
	{
		id: "REV_DAP",
		name: "Accommodation (DAP)",
		kind: "rev",
		col: "rev_dap"
	},
	{
		id: "REV_ADDL",
		name: "Additional services",
		kind: "rev",
		col: "rev_addl"
	},
	{
		id: "REV_OTHER",
		name: "Accommodation supplement",
		kind: "rev",
		col: "rev_other"
	},
	{
		id: "REVENUE",
		name: "Total revenue",
		kind: "sub",
		col: "revenue"
	},
	{
		id: "EXP_CARE_WAGES",
		name: "Care wages",
		kind: "exp",
		col: "exp_care_wages"
	},
	{
		id: "EXP_AGENCY",
		name: "Agency premium",
		kind: "exp",
		col: "exp_agency"
	},
	{
		id: "EXP_CATERING",
		name: "Catering & consumables",
		kind: "exp",
		col: "exp_catering"
	},
	{
		id: "EXP_PROPERTY",
		name: "Property & utilities",
		kind: "exp",
		col: "exp_property"
	},
	{
		id: "EXP_ADMIN",
		name: "Admin & corporate",
		kind: "exp",
		col: "exp_admin"
	},
	{
		id: "EBITDA",
		name: "EBITDA",
		kind: "sub",
		col: "ebitda"
	},
	{
		id: "DEP",
		name: "Depreciation",
		kind: "below",
		col: "dep"
	},
	{
		id: "INT",
		name: "Interest",
		kind: "below",
		col: "intr"
	},
	{
		id: "NPBT",
		name: "Net profit before tax",
		kind: "sub",
		col: "npbt"
	}
];
function asOfMonth(boot) {
	return boot.months.filter((m) => m.isActual).map((m) => m.month).sort().at(-1);
}
/** Months covered by a period ending at `asOf` in the given mode (FY = the whole financial year of asOf). */
function periodMonths(boot, asOf, mode) {
	const m = boot.months.find((x) => x.month === asOf);
	if (mode === "MONTH") return [asOf];
	const fy = boot.months.filter((x) => x.fyYear === m.fyYear).map((x) => x.month).sort();
	return mode === "YTD" ? fy.filter((x) => x <= asOf) : fy;
}
function shiftYear(month, years) {
	const [y, mo] = month.split("-");
	return `${Number(y) + years}-${mo}-01`;
}
function sumRows(rows, months, homes) {
	const ms = new Set(months);
	const t = {};
	for (const l of PL_LINES) t[l.id] = 0;
	t.obd = 0;
	t.abd = 0;
	t.care_hours = 0;
	for (const r of rows) {
		if (!ms.has(r.month) || homes && !homes.includes(r.residence_id)) continue;
		for (const l of PL_LINES) t[l.id] += Number(r[l.col]);
		t.obd += r.obd;
		t.abd += r.beds * r.days;
		t.care_hours += r.care_hours;
	}
	const last = months.slice().sort().at(-1);
	t.cash = 0;
	t.rad = 0;
	t.rec = 0;
	t.ppe = 0;
	t.pay = 0;
	t.loan = 0;
	t.equity = 0;
	for (const r of rows) {
		if (r.month !== last || homes && !homes.includes(r.residence_id)) continue;
		t.cash += r.cash;
		t.rad += r.rad;
		t.rec += r.rec;
		t.ppe += r.ppe;
		t.pay += r.pay;
		t.loan += r.loan;
		t.equity += r.equity;
	}
	return t;
}
function budgetTotals(boot, months, homes) {
	const ms = new Set(months);
	const t = {};
	for (const l of PL_LINES) t[l.id] = 0;
	for (const b of boot.budgetGl) {
		if (!ms.has(b.month) || homes && !homes.includes(b.residence_id)) continue;
		if (b.account_id in t) t[b.account_id] += Number(b.amount);
	}
	t.REVENUE = [
		"REV_ANACC",
		"REV_BDF",
		"REV_DAP",
		"REV_ADDL",
		"REV_OTHER"
	].reduce((a, k) => a + t[k], 0);
	const exp = [
		"EXP_CARE_WAGES",
		"EXP_AGENCY",
		"EXP_CATERING",
		"EXP_PROPERTY",
		"EXP_ADMIN"
	].reduce((a, k) => a + t[k], 0);
	t.EBITDA = t.REVENUE - exp;
	t.NPBT = t.EBITDA - t.DEP - t.INT;
	let occW = 0, beds = 0;
	for (const d of boot.budgetDrivers) {
		if (d.driver_id !== "occupancy_pct" || !ms.has(d.month) || homes && !homes.includes(d.residence_id)) continue;
		const b = boot.residences.find((r) => r.id === d.residence_id)?.beds ?? 0;
		occW += Number(d.value) * b;
		beds += b;
	}
	t.occupancy = beds ? occW / beds : NaN;
	return t;
}
function kpis(t) {
	return {
		revenue: t.REVENUE,
		ebitda: t.EBITDA,
		margin: t.REVENUE ? t.EBITDA / t.REVENUE * 100 : 0,
		occupancy: t.abd ? t.obd / t.abd * 100 : t.occupancy ?? 0,
		labourPct: t.REVENUE ? (t.EXP_CARE_WAGES + t.EXP_AGENCY) / t.REVENUE * 100 : 0,
		cash: t.cash
	};
}
/** Signed EBITDA impact of a line variance (actual - budget), positive = good for EBITDA. */
function ebitdaImpact(lineId, actual, budget) {
	return lineId.startsWith("EXP") ? budget - actual : actual - budget;
}
/** EBITDA budget -> actual bridge by home x line, largest movers first, remainder collapsed. */
function ebitdaBridge(boot, run, months, homes, top = 5) {
	const steps = [];
	const hs = homes ?? boot.residences.map((r) => r.id);
	for (const h of hs) {
		const a = sumRows(run.all, months, [h]);
		const b = budgetTotals(boot, months, [h]);
		for (const l of PL_LINES.filter((x) => x.kind === "rev" || x.kind === "exp")) {
			const imp = ebitdaImpact(l.id, a[l.id], b[l.id]);
			steps.push({
				home: h,
				homeName: boot.residences.find((r) => r.id === h).name,
				line: l.id,
				lineName: l.name,
				impact: imp
			});
		}
	}
	steps.sort((x, y) => Math.abs(y.impact) - Math.abs(x.impact));
	const head = steps.slice(0, top);
	const rest = steps.slice(top).reduce((s, x) => s + x.impact, 0);
	const a = sumRows(run.all, months, homes);
	return {
		budget: budgetTotals(boot, months, homes).EBITDA,
		actual: a.EBITDA,
		steps: head,
		other: rest
	};
}

//#endregion
export { asOfMonth, budgetTotals, ebitdaBridge, kpis, periodMonths, shiftYear, sumRows };