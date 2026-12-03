import { expect, test } from "bun:test";
import { fail, ok, printResult } from "./cli-result.ts";

/** A stream that takes each write only after a delay, like a slow pipe */
function slowStream() {
  const written: string[] = [];
  return {
    written,
    write(chunk: string, callback: () => void) {
      setTimeout(() => {
        written.push(chunk);
        callback();
      }, 5);
      return false;
    },
  };
}

test("printResult resolves only after both streams have taken all the text", async () => {
  const out = slowStream();
  const err = slowStream();
  const big = "x".repeat(300_000);
  await printResult({ ...ok(big), stderr: "warn\n" }, out, err);
  expect(out.written.join("")).toBe(`${big}\n`);
  expect(err.written).toEqual(["warn\n"]);
});

test("printResult skips an empty stream", async () => {
  const out = slowStream();
  const err = slowStream();
  await printResult(fail("boom"), out, err);
  expect(out.written).toEqual([]);
  expect(err.written).toEqual(["boom\n"]);
});
