/**
 * Operator hints - every worker gets each hint once, in its next prompt
 *
 * With two workers, a hint used to go to whichever worker built its prompt
 * first; the other never saw it. Each worker now keeps its own place in one
 * shared list, and a hint is dropped once every live worker has had it.
 */

export class HintQueue {
  private hints: string[] = [];
  /** Per worker id: how many of `hints` it has had */
  private seen = new Map<number, number>();

  add(text: string): void {
    this.hints.push(text);
  }

  /** The hints `worker` has not had yet; `alive` lists the workers still running */
  take(worker: number, alive: number[]): string[] {
    const taken = this.hints.slice(this.seen.get(worker) ?? 0);
    this.seen.set(worker, this.hints.length);
    this.trim(alive);
    return taken;
  }

  /** Whether `worker` has a hint it has not had yet */
  has(worker: number): boolean {
    return this.hints.length > (this.seen.get(worker) ?? 0);
  }

  /** Hints some live worker has yet to get */
  pending(alive: number[]): number {
    return this.hints.length - this.lowest(alive);
  }

  private lowest(alive: number[]): number {
    if (alive.length === 0) return this.hints.length;
    return Math.min(...alive.map((w) => this.seen.get(w) ?? 0));
  }

  private trim(alive: number[]): void {
    const done = this.lowest(alive);
    if (done === 0) return;
    this.hints = this.hints.slice(done);
    for (const [w, n] of this.seen) this.seen.set(w, Math.max(0, n - done));
  }
}

/** The operator's hints as the prompt shows them (null: none) */
export function formatHints(hints: string[]): string | null {
  if (hints.length === 0) return null;
  if (hints.length === 1)
    return `\n\nUser hint for this iteration:\n${hints[0]}`;
  const list = hints.map((h, i) => `${i + 1}. ${h}`).join("\n");
  return `\n\nUser hints for this iteration:\n${list}`;
}
