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

interface Writable {
  write(chunk: string, callback: (error?: Error | null) => void): boolean;
}

/**
 * Write text and wait until the stream has taken all of it. Exiting right
 * after a plain write cuts output going into a slow pipe (ssh, `| head`) at
 * 64 KiB, which truncated `ml-ralph snapshot` over ssh.
 */
const writeFully = (stream: Writable, text: string) =>
  new Promise<void>((done) => {
    if (!text) {
      done();
      return;
    }
    stream.write(text, () => done());
  });

/** Print a command's result in full; the caller exits with its code afterwards */
export async function printResult(
  result: CliResult,
  out: Writable = process.stdout,
  err: Writable = process.stderr,
): Promise<void> {
  await writeFully(out, result.stdout);
  await writeFully(err, result.stderr);
}
