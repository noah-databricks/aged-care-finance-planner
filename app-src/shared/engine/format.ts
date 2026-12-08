// Finance formatting shared by the app and the agents (so AI text and the screen use identical strings).
export function money(v: number, opts: { compact?: boolean; sign?: boolean; dp?: number } = {}): string {
  const { compact = true, sign = false } = opts;
  if (!Number.isFinite(v)) return '–';
  const neg = v < 0, a = Math.abs(v);
  let s: string;
  if (!compact) s = a.toLocaleString('en-AU', { maximumFractionDigits: 0 });
  else if (a >= 1e6) s = `${(a / 1e6).toFixed(opts.dp ?? 2)}M`;
  else if (a >= 1e3) s = `${(a / 1e3).toFixed(opts.dp ?? 0)}K`;
  else s = a.toFixed(0);
  s = `A$${s}`;
  if (neg) return `(${s})`;
  return sign && v > 0 ? `+${s}` : s;
}
/** Thousands for dense grids: 1,234 / (1,234). */
export function k(v: number): string {
  if (!Number.isFinite(v)) return '–';
  const r = Math.round(v / 1000);
  if (r === 0) return '–';
  const s = Math.abs(r).toLocaleString('en-AU');
  return r < 0 ? `(${s})` : s;
}
export function pct(v: number, dp = 1, sign = false): string {
  if (!Number.isFinite(v)) return '–';
  const s = `${Math.abs(v).toFixed(dp)}%`;
  return v < 0 ? `(${s})` : sign && v > 0 ? `+${s}` : s;
}
export function pts(v: number, dp = 1): string {
  if (!Number.isFinite(v)) return '–';
  const s = `${Math.abs(v).toFixed(dp)} pts`;
  return v < 0 ? `(${s})` : `+${s}`;
}
export function num(v: number, dp = 0): string {
  return Number.isFinite(v) ? v.toLocaleString('en-AU', { minimumFractionDigits: dp, maximumFractionDigits: dp }) : '–';
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function monthLabel(m: string): string {
  return `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;
}
export const monthShort = (m: string) => MON[Number(m.slice(5, 7)) - 1];
export function monthLong(m: string): string {
  const d = new Date(`${m}T00:00:00Z`);
  return d.toLocaleDateString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
