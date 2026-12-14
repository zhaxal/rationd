// Timezone-aware date helpers built on the Intl API (no dependency, DST-safe).

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function safeTz(timeZone?: string): string {
  return timeZone && isValidTimeZone(timeZone) ? timeZone : "UTC";
}

function tzOffsetMs(date: Date, timeZone: string): number {
  const tz = safeTz(timeZone);
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = dtf.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const hour = map.hour === "24" ? 0 : Number(map.hour);
  const asUTC = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    hour,
    Number(map.minute),
    Number(map.second),
    date.getUTCMilliseconds(),
  );
  return asUTC - date.getTime();
}

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidCalendarDate(dateStr: string): boolean {
  const m = CALENDAR_DATE_RE.exec(dateStr);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

export function shiftCalendarDate(dateStr: string, days: number): string {
  if (!isValidCalendarDate(dateStr)) return dateStr;
  const [y, m, d] = dateStr.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  const sy = shifted.getUTCFullYear();
  if (sy < 1) return "0001-01-01";
  if (sy > 9999) return "9999-12-31";
  return shifted.toISOString().slice(0, 10);
}

export const shiftDate = shiftCalendarDate;

export function zonedWallToUtc(
  dateStr: string,
  timeStr: string,
  timeZone: string,
): Date {
  const tz = safeTz(timeZone);
  const naive = new Date(`${dateStr}T${timeStr}Z`).getTime();
  if (!Number.isFinite(naive)) return new Date(NaN);
  const off1 = tzOffsetMs(new Date(naive), tz);
  let utc = naive - off1;
  const off2 = tzOffsetMs(new Date(utc), tz);
  if (off2 !== off1) utc = naive - off2;
  return new Date(utc);
}

export function dayBoundsInTz(
  dateStr: string,
  timeZone: string,
): { start: Date; end: Date } {
  const tz = safeTz(timeZone);
  // Start slightly past midnight when computing wall boundary so spring-forward
  // midnight-missing zones (e.g. America/Sao_Paulo 00:00->01:00) map cleanly.
  const start = zonedWallToUtc(dateStr, "00:00:00.000", tz);
  const nextDayStr = shiftCalendarDate(dateStr, 1);
  const end = zonedWallToUtc(nextDayStr, "00:00:00.000", tz);
  return { start, end };
}

export function localDateInTz(date: Date | string, timeZone: string): string {
  const tz = safeTz(timeZone);
  const d = typeof date === "string" ? new Date(date) : date;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export const dateInTz = localDateInTz;

export function localTimeInTz(date: Date | string, timeZone: string): string {
  const tz = safeTz(timeZone);
  const d = typeof date === "string" ? new Date(date) : date;
  const hms = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(d);
  const normalised = hms.startsWith("24:") ? `00:${hms.slice(3)}` : hms;
  return `${normalised}.${String(d.getUTCMilliseconds()).padStart(3, "0")}`;
}

export function todayInTz(timeZone: string): string {
  return localDateInTz(new Date(), timeZone);
}

export function todayStr(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function consumedAtFor(date: string): string {
  if (date === todayStr()) return new Date().toISOString();
  return new Date(`${date}T12:00:00`).toISOString();
}

export function formatTime(value: string | number | Date = new Date()): string {
  return new Date(value).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function weekEnding(end: string): string[] {
  const [y, m, d] = end.split("-").map(Number);
  const out: string[] = [];
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(Date.UTC(y, m - 1, d - i));
    out.push(dt.toISOString().slice(0, 10));
  }
  return out;
}

export function stripEnding(date: string, today: string): string {
  const forward = shiftDate(date, 3);
  return forward > today ? today : forward;
}

export function prettyDate(date: string): string {
  const d = new Date(`${date}T00:00:00`);
  const today = todayStr();
  if (date === today) return "Today";
  if (date === shiftDate(today, -1)) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}
