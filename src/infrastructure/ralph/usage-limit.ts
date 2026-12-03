/**
 * Claude usage limits - a subscription's 5-hour or weekly limit pauses a run
 *
 * When the account behind the agent hits its usage limit, `claude -p` prints
 * "You've hit your 5-hour limit · resets 6:50am (UTC)" and exits 1. That is not
 * a crash: the runner waits until the limit resets and runs the iteration again.
 */

const MINUTE = 60_000;
/** Waiting starts this long after the stated reset, which has minute precision */
const MARGIN_MS = MINUTE;
/** When the message names no reset time, try again after this long */
export const UNKNOWN_RESET_WAIT_MS = 15 * MINUTE;
/** A stated reset further away than this is a misread: wait the default instead */
const MAX_WAIT_MS = 8 * 24 * 60 * MINUTE;

const LIMIT_RE =
  /(?:you've hit your\b[^\n]*\blimit|you have hit your\b[^\n]*\blimit|usage limit reached)/i;
/** "Claude AI usage limit reached|1733212800": the reset as epoch seconds */
const EPOCH_RE = /usage limit reached\|(\d{9,11})/i;
/** "resets 6:50am (UTC)", "resets 3pm (America/New_York)", "resets Dec 4, 3pm (UTC)", "resets Dec 4 at 3pm" */
const RESET_RE =
  /resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b(?:\s*\(([^)]+)\))?/i;
const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

/** Claude's output says the account hit a usage limit */
export const isUsageLimit = (text: string): boolean => LIMIT_RE.test(text);

/** The claude process stopped at a usage limit; retry after `resetAt` (epoch ms) */
export class UsageLimitError extends Error {
  constructor(
    readonly resetAt: number,
    readonly detail: string,
  ) {
    super(`Claude usage limit: ${detail}`);
    this.name = "UsageLimitError";
  }
}

/** How far `timeZone`'s wall clock is ahead of UTC at `t` (ms); 0 for an unknown zone */
function zoneOffset(timeZone: string, t: number): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    }).formatToParts(t);
    const get = (type: string) =>
      Number(parts.find((p) => p.type === type)?.value ?? 0);
    const wall = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second"),
    );
    return wall - Math.floor(t / 1000) * 1000;
  } catch {
    // An unknown zone name: read the time as UTC
    return 0;
  }
}

/** The wall-clock date (year, month, day) in `timeZone` at `t` */
function zoneDate(timeZone: string, t: number) {
  const d = new Date(t + zoneOffset(timeZone, t));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
  };
}

/** Epoch ms of a wall-clock time in `timeZone` */
function fromZone(
  timeZone: string,
  wall: { year: number; month: number; day: number; minutes: number },
): number {
  const guess =
    Date.UTC(wall.year, wall.month, wall.day) + wall.minutes * MINUTE;
  return guess - zoneOffset(timeZone, guess - zoneOffset(timeZone, guess));
}

/** The reset a "resets ..." phrase names, as epoch ms after `now`; null if it names none */
function statedReset(text: string, now: number): number | null {
  const epoch = EPOCH_RE.exec(text);
  if (epoch?.[1]) return Number(epoch[1]) * 1000;
  const m = RESET_RE.exec(text);
  if (!m) return null;
  const [, monthName, dayText, hourText, minuteText, ampm, zone] = m;
  const hour12 = Number(hourText) % 12;
  const minutes =
    (ampm?.toLowerCase() === "pm" ? hour12 + 12 : hour12) * 60 +
    Number(minuteText ?? 0);
  const timeZone = zone?.trim() || "UTC";
  const today = zoneDate(timeZone, now);
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : -1;
  if (monthName && month < 0) return null;
  const date =
    month >= 0 ? { ...today, month, day: Number(dayText) } : { ...today };
  let reset = fromZone(timeZone, { ...date, minutes });
  // A time of day already past is tomorrow's; a date already past is next year's
  if (month < 0 && reset <= now)
    reset = fromZone(timeZone, { ...date, day: date.day + 1, minutes });
  if (month >= 0 && reset < now - 24 * 60 * MINUTE)
    reset = fromZone(timeZone, { ...date, year: date.year + 1, minutes });
  return reset;
}

/**
 * When to run the iteration again after a usage-limit message: a minute
 * after the reset it states, or 15 minutes from `now` when it states none
 * (or one that cannot be right).
 */
export function usageLimitResetAt(text: string, now = Date.now()): number {
  const reset = statedReset(text, now);
  if (reset === null || reset - now > MAX_WAIT_MS)
    return now + UNKNOWN_RESET_WAIT_MS;
  return Math.max(reset, now) + MARGIN_MS;
}

/** Sleep until `until` (epoch ms) in steps of at most `pollMs`; returns early once `stop()` is true */
export async function waitUntil(
  until: number,
  pollMs: number,
  stop: () => boolean,
): Promise<void> {
  while (!stop() && Date.now() < until) {
    await Bun.sleep(Math.max(1, Math.min(pollMs, until - Date.now())));
  }
}
