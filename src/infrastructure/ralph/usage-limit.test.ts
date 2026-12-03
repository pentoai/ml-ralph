import { describe, expect, test } from "bun:test";
import {
  isUsageLimit,
  UNKNOWN_RESET_WAIT_MS,
  usageLimitResetAt,
} from "./usage-limit.ts";

const MINUTE = 60_000;
const at = (iso: string) => Date.parse(iso);

describe("isUsageLimit", () => {
  test("recognises the usage-limit messages", () => {
    expect(
      isUsageLimit("You've hit your 5-hour limit · resets 6:50am (UTC)"),
    ).toBe(true);
    expect(
      isUsageLimit("You've hit your weekly limit · resets Dec 7, 6pm (UTC)"),
    ).toBe(true);
    expect(isUsageLimit("Claude AI usage limit reached|1733212800")).toBe(true);
  });

  test("ignores other output", () => {
    expect(isUsageLimit("The limit of the GLM is 0.95")).toBe(false);
    expect(isUsageLimit("Error: ENOENT")).toBe(false);
  });
});

describe("usageLimitResetAt", () => {
  const now = at("2026-12-03T05:51:36Z");

  test("a time of day later today, plus a minute", () => {
    expect(
      usageLimitResetAt(
        "You've hit your 5-hour limit · resets 6:50am (UTC)",
        now,
      ),
    ).toBe(at("2026-12-03T06:51:00Z"));
  });

  test("a time of day already past is tomorrow", () => {
    expect(
      usageLimitResetAt("You've hit your 5-hour limit · resets 3am (UTC)", now),
    ).toBe(at("2026-12-04T03:01:00Z"));
  });

  test("pm and 12 o'clock", () => {
    expect(usageLimitResetAt("resets 3:15pm (UTC)", now)).toBe(
      at("2026-12-03T15:16:00Z"),
    );
    expect(usageLimitResetAt("resets 12pm (UTC)", now)).toBe(
      at("2026-12-03T12:01:00Z"),
    );
    expect(usageLimitResetAt("resets 12am (UTC)", now)).toBe(
      at("2026-12-04T00:01:00Z"),
    );
  });

  test("a named time zone", () => {
    // 1am in New York is 06:00 UTC in December
    expect(usageLimitResetAt("resets 1am (America/New_York)", now)).toBe(
      at("2026-12-03T06:01:00Z"),
    );
  });

  test("a date", () => {
    expect(
      usageLimitResetAt(
        "You've hit your weekly limit · resets Dec 7, 6pm (UTC)",
        now,
      ),
    ).toBe(at("2026-12-07T18:01:00Z"));
    expect(usageLimitResetAt("resets Dec 7 at 6pm", now)).toBe(
      at("2026-12-07T18:01:00Z"),
    );
  });

  test("an epoch reset", () => {
    expect(
      usageLimitResetAt("Claude AI usage limit reached|1796277600", now),
    ).toBe(1796277600 * 1000 + MINUTE);
  });

  test("no stated reset, or an unknown zone: a default wait, or the time read as UTC", () => {
    expect(usageLimitResetAt("You've hit your limit", now)).toBe(
      now + UNKNOWN_RESET_WAIT_MS,
    );
    expect(usageLimitResetAt("resets 6:50am (Mars/Olympus)", now)).toBe(
      at("2026-12-03T06:51:00Z"),
    );
  });

  test("a reset already past waits only the margin", () => {
    expect(
      usageLimitResetAt("Claude AI usage limit reached|1700000000", now),
    ).toBe(now + MINUTE);
  });
});
