/** What a control command prints and exits with, and the helpers that build it */

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const ok = (stdout: string): CliResult => ({
  code: 0,
  stdout: stdout.endsWith("\n") ? stdout : `${stdout}\n`,
  stderr: "",
});

export const fail = (stderr: string, code = 1): CliResult => ({
  code,
  stdout: "",
  stderr: stderr.endsWith("\n") ? stderr : `${stderr}\n`,
});

export const json = (value: unknown) => ok(JSON.stringify(value, null, 2));
