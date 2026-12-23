import { describe, expect, test } from "bun:test";
import { dropChance, isDrop } from "./regression.ts";

const of = (hits: number, runs: number) => ({ hits, runs });

describe("dropChance", () => {
  test("is Fisher's one-sided exact test", () => {
    // 5/5 -> 1/5: (C(5,1) C(5,5) + C(5,0) C(5,6)) / C(10,6) = 5/210
    expect(dropChance(of(5, 5), of(1, 5))).toBeCloseTo(5 / 210, 12);
    // 1/1 -> 0/1: one of the two runs passed, and it is as likely to be either
    expect(dropChance(of(1, 1), of(0, 1))).toBeCloseTo(0.5, 12);
    expect(dropChance(of(3, 5), of(3, 5))).toBeGreaterThan(0.5);
  });

  test("no hits, all hits or no runs is no evidence", () => {
    expect(dropChance(of(0, 5), of(0, 5))).toBe(1);
    expect(dropChance(of(5, 5), of(5, 5))).toBe(1);
    expect(dropChance(of(0, 0), of(0, 0))).toBe(1);
  });
});

describe("isDrop", () => {
  test("five runs a side: a collapse is a drop, one or two or three lost runs are not", () => {
    expect(isDrop(of(5, 5), of(1, 5))).toBe(true);
    expect(isDrop(of(4, 5), of(0, 5))).toBe(true);
    for (const b of [2, 3, 4, 5]) {
      expect(isDrop(of(5, 5), of(b, 5))).toBe(false);
    }
  });

  test("more runs see smaller drops", () => {
    expect(isDrop(of(20, 25), of(14, 25))).toBe(false);
    expect(isDrop(of(20, 25), of(13, 25))).toBe(true);
  });

  test("one run a side never shows a drop", () => {
    expect(isDrop(of(1, 1), of(0, 1))).toBe(false);
  });

  test("an improvement is never a drop", () => {
    expect(isDrop(of(0, 5), of(5, 5))).toBe(false);
  });
});
