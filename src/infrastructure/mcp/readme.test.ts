import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { PROMPTS } from "../control/manual.ts";
import { RESOURCES, TOOLS } from "./server.ts";

const HEADING = "### Let your agent operate it (MCP)";
const README = await Bun.file(
  join(import.meta.dir, "../../../README.md"),
).text();

/** The backticked names in the second cell of the `**label**` row of the README's MCP table */
function listedIn(label: string): string[] {
  const start = README.indexOf(`\n${HEADING}\n`);
  if (start === -1) throw new Error(`README.md has no "${HEADING}" section`);
  const section = README.slice(start + HEADING.length).split(/\n#{1,3} /)[0];
  const row = section
    ?.split("\n")
    .find((line) => line.startsWith(`| **${label}**`));
  if (!row) throw new Error(`README.md's MCP table has no "${label}" row`);
  const cell = row.split("|")[2] ?? "";
  return [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
}

describe("README's MCP table", () => {
  test.each([
    ["Tools", TOOLS],
    ["Resources", RESOURCES],
    ["Prompts", PROMPTS],
  ])("the %s row lists exactly what the server registers", (label, defs) => {
    const registered = defs.map((def) => def.name);
    const listed = listedIn(label);
    expect({
      missing: registered.filter((name) => !listed.includes(name)),
      // Not registered, or listed a second time
      extra: listed.filter(
        (name, i) => !registered.includes(name) || listed.indexOf(name) !== i,
      ),
    }).toEqual({ missing: [], extra: [] });
  });

  test("every resource is at ml-ralph://<name>, as the Resources row says", () => {
    expect(RESOURCES.map((def) => def.uri)).toEqual(
      RESOURCES.map((def) => `ml-ralph://${def.name}`),
    );
  });
});
