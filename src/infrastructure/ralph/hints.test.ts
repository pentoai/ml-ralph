import { expect, test } from "bun:test";
import { formatHints, HintQueue } from "./hints.ts";

test("every worker gets each hint once", () => {
  const q = new HintQueue();
  q.add("try stacking");
  expect(q.pending([1, 2])).toBe(1);
  expect(q.take(1, [1, 2])).toEqual(["try stacking"]);
  expect(q.take(1, [1, 2])).toEqual([]);
  expect(q.pending([1, 2])).toBe(1);
  q.add("then tune");
  expect(q.take(2, [1, 2])).toEqual(["try stacking", "then tune"]);
  expect(q.pending([1, 2])).toBe(1);
  expect(q.take(1, [1, 2])).toEqual(["then tune"]);
  expect(q.pending([1, 2])).toBe(0);
});

test("a retired worker does not hold hints back from the others", () => {
  const q = new HintQueue();
  q.add("a");
  expect(q.take(2, [2])).toEqual(["a"]);
  expect(q.pending([2])).toBe(0);
  q.add("b");
  expect(q.take(2, [2])).toEqual(["b"]);
  expect(q.pending([])).toBe(0);
});

test("formatHints: none, one, several", () => {
  expect(formatHints([])).toBeNull();
  expect(formatHints(["a"])).toBe("\n\nUser hint for this iteration:\na");
  expect(formatHints(["a", "b"])).toBe(
    "\n\nUser hints for this iteration:\n1. a\n2. b",
  );
});
