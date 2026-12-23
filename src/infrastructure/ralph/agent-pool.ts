/**
 * Which of a run's agents to use: the first in `--agent` order that is not at
 * its usage limit. Shared by the run's workers and its verifier.
 */

import { DEFAULT_AGENT } from "./agent.ts";

export class AgentPool {
  /** When each limited agent may be tried again (epoch ms) */
  private limited = new Map<string, number>();

  constructor(readonly agents: string[] = [DEFAULT_AGENT]) {}

  limit(agent: string, resetAt: number): void {
    this.limited.set(agent, resetAt);
  }

  /** Every agent: those not at a limit in `--agent` order, then the others, the soonest back first */
  order(now = Date.now()): string[] {
    const until = (agent: string) => {
      const at = this.limited.get(agent) ?? 0;
      return at > now ? at : 0;
    };
    // A stable sort: agents with no limit keep their order
    return [...this.agents].sort((a, b) => until(a) - until(b));
  }

  /** The agent to use, and when it is back if every agent is at a limit */
  next(now = Date.now()): { agent: string; resetAt?: number } {
    const agent = this.order(now)[0] ?? DEFAULT_AGENT;
    const resetAt = this.limited.get(agent) ?? 0;
    return resetAt > now ? { agent, resetAt } : { agent };
  }
}
