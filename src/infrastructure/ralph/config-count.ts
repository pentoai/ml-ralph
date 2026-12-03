/** Whole-number settings read from .ml-ralph/config.json */

import { join } from "node:path";

export type ConfigCountResult =
  | { ok: true; value: number }
  | { ok: false; error: string };

/** A non-negative integer from config.json; unset (or no readable config) gives the fallback */
export async function readConfigCount(
  projectPath: string,
  key: string,
  fallback: number,
): Promise<ConfigCountResult> {
  let value: unknown;
  try {
    const config = (await Bun.file(
      join(projectPath, ".ml-ralph/config.json"),
    ).json()) as Record<string, unknown> | null;
    value = config?.[key];
  } catch {
    return { ok: true, value: fallback };
  }
  if (value === undefined || value === null)
    return { ok: true, value: fallback };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return {
      ok: false,
      error: `config.json: ${key} must be a non-negative integer (got ${JSON.stringify(value)})`,
    };
  }
  return { ok: true, value };
}
