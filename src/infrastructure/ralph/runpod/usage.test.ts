import { describe, expect, test } from "bun:test";
import { describePodUsage, splitPodUsage } from "./usage.ts";

const line =
  '[pod-usage] {"wall_s":750,"gpu_util_mean":23.4,"gpu_util_max":98,"gpu_mem_peak_mib":6246,"gpu_mem_total_mib":49140,"cpu_load_mean":7.5,"vcpus":16}';

describe("splitPodUsage", () => {
  test("takes the usage lines out of the text and parses them", () => {
    const { text, usage } = splitPodUsage(`a\n${line}\nb`);
    expect(text).toBe("a\nb");
    expect(usage).toEqual([
      {
        wall_s: 750,
        gpu_util_mean: 23.4,
        gpu_util_max: 98,
        gpu_mem_peak_mib: 6246,
        gpu_mem_total_mib: 49140,
        cpu_load_mean: 7.5,
        vcpus: 16,
      },
    ]);
  });

  test("a line that does not parse stays in the text", () => {
    const bad = "[pod-usage] {not json";
    const partial = '[pod-usage] {"wall_s":1}';
    expect(splitPodUsage(`${bad}\n${partial}`)).toEqual({
      text: `${bad}\n${partial}`,
      usage: [],
    });
  });
});

test("describePodUsage says how busy the GPU and the CPUs were", () => {
  const [u] = splitPodUsage(line).usage;
  if (!u) throw new Error("no usage");
  expect(describePodUsage(u)).toBe(
    "12.5 min on the pod; GPU busy 23% on average (max 98%), GPU memory peak 6.1 of 48.0 GB; CPU load 7.5 of 16 vCPUs",
  );
  expect(describePodUsage({ ...u, gpu_mem_total_mib: 0 })).toContain(
    "no GPU reading",
  );
});
