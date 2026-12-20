import { delegraT } from "@/i18n/delegra";

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;

export function timeAgo(date: Date | string): string {
  const now = Date.now();
  const then = new Date(date).getTime();
  const seconds = Math.round((now - then) / 1000);

  if (seconds < MINUTE) return delegraT("just now");
  if (seconds < HOUR) {
    const m = Math.floor(seconds / MINUTE);
    return delegraT("{{count}}m ago", { values: { count: m } });
  }
  if (seconds < DAY) {
    const h = Math.floor(seconds / HOUR);
    return delegraT("{{count}}h ago", { values: { count: h } });
  }
  if (seconds < WEEK) {
    const d = Math.floor(seconds / DAY);
    return delegraT("{{count}}d ago", { values: { count: d } });
  }
  if (seconds < MONTH) {
    const w = Math.floor(seconds / WEEK);
    return delegraT("{{count}}w ago", { values: { count: w } });
  }
  const mo = Math.floor(seconds / MONTH);
  return delegraT("{{count}}mo ago", { values: { count: mo } });
}
