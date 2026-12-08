//#region shared/engine/format.ts
function money(v, opts = {}) {
	const { compact = true, sign = false } = opts;
	if (!Number.isFinite(v)) return "–";
	const neg = v < 0, a = Math.abs(v);
	let s;
	if (!compact) s = a.toLocaleString("en-AU", { maximumFractionDigits: 0 });
	else if (a >= 1e6) s = `${(a / 1e6).toFixed(opts.dp ?? 2)}M`;
	else if (a >= 1e3) s = `${(a / 1e3).toFixed(opts.dp ?? 0)}K`;
	else s = a.toFixed(0);
	s = `A$${s}`;
	if (neg) return `(${s})`;
	return sign && v > 0 ? `+${s}` : s;
}
function pct(v, dp = 1, sign = false) {
	if (!Number.isFinite(v)) return "–";
	const s = `${Math.abs(v).toFixed(dp)}%`;
	return v < 0 ? `(${s})` : sign && v > 0 ? `+${s}` : s;
}
function pts(v, dp = 1) {
	if (!Number.isFinite(v)) return "–";
	const s = `${Math.abs(v).toFixed(dp)} pts`;
	return v < 0 ? `(${s})` : `+${s}`;
}
function num(v, dp = 0) {
	return Number.isFinite(v) ? v.toLocaleString("en-AU", {
		minimumFractionDigits: dp,
		maximumFractionDigits: dp
	}) : "–";
}
function monthLong(m) {
	return (/* @__PURE__ */ new Date(`${m}T00:00:00Z`)).toLocaleDateString("en-AU", {
		month: "long",
		year: "numeric",
		timeZone: "UTC"
	});
}

//#endregion
export { money, monthLong, num, pct, pts };