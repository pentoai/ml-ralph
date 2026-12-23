/**
 * `ml-ralph _acp run|review <agent>` - one prompt on an ACP agent, as claude
 * would print it. Reads the prompt on stdin.
 *
 *   run     every event as stream-json lines, like `claude --output-format stream-json`
 *   review  only the result line, like `claude --output-format json`; the agent may only read
 *
 * A failed turn prints an `agent_failure` line and exits 1.
 */

import { runAcpAgent } from "../agent.ts";
import { failureLine } from "../agent-failure.ts";

const isResult = (line: string) => line.startsWith('{"type":"result"');

const print = (line: string) =>
  new Promise<void>((resolve) => {
    process.stdout.write(`${line}\n`, () => resolve());
  });

export async function runAcpBridge(args: string[]): Promise<number> {
  const [mode, agent] = args;
  if ((mode !== "run" && mode !== "review") || !agent) {
    process.stderr.write("Usage: ml-ralph _acp run|review <agent>\n");
    return 2;
  }
  const prompt = await Bun.stdin.text();
  const failure = await runAcpAgent(agent, mode, prompt, {
    cwd: process.cwd(),
    env: process.env,
    onLine: (line) => {
      if (mode === "run" || isResult(line)) void print(line);
    },
    onKill: (kill) => {
      // A review is stopped by signalling this process alone: the agent must go with it
      process.on("SIGTERM", () => {
        kill();
        process.exit(143);
      });
    },
  });
  if (!failure) {
    await print("");
    return 0;
  }
  process.stderr.write(`${failure.message}\n`);
  await print(failureLine(failure));
  return 1;
}
