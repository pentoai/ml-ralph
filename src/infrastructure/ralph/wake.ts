/**
 * When a worker's next iteration starts. An agent that has handed its
 * experiments to the background (`--background`) ends its iteration instead
 * of waiting in it; the runner starts the worker's next iteration only when
 * one of its tasks ends, the operator sends a hint, or a long task is due a
 * check. Meanwhile no claude session runs, so waiting costs nothing.
 *
 * A worker that ended an iteration with nothing running, nothing started and
 * no experiment logged is parked while another worker's tasks run: it wakes
 * when any task ends (there is news), or once nothing runs anywhere (then the
 * idle count decides). One that just handed in a result runs again at once:
 * it has its next experiment to start, and a pod may be free for it.
 */

import {
  type BackgroundState,
  markSeen,
  readBackground,
  tailBackgroundLog,
} from "./background.ts";
import { readConfigCount } from "./config-count.ts";
import { readLogFile } from "./log-parser.ts";
import { readRunpodConfig } from "./runpod/config.ts";

export interface WakeWorker {
  id: number;
  /** More than one worker: tasks carry the worker number */
  tagged: boolean;
}

interface WorkerWaitState {
  /** When it ended an idle iteration while other work ran (null: not parked) */
  parkedAt: number | null;
  /** When its last check-in (or iteration) ended while its tasks ran */
  checkedAt: number | null;
  /** Start of its previous iteration: background evals that ended since then are its to hand in */
  previousStart: string | null;
}

export interface WakeDeps {
  read?: (projectPath: string) => Promise<BackgroundState[]>;
  /** The project's executor (default: config.json's) */
  executor?: typeof readRunpodConfig;
  /** The project's log events (default: log.jsonl) */
  log?: (
    projectPath: string,
  ) => Promise<{ type?: unknown; ts?: unknown; worker?: unknown }[]>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type WakeReason = "hint" | "finished" | "ready" | "check";

const DEFAULT_POLL_MS = 15_000;
/** Default `wake_check_minutes`: a worker whose tasks run this long hears how they are doing */
const DEFAULT_WAKE_CHECK_MINUTES = 120;

/** `wake_check_minutes` from config.json in milliseconds: default 120 min, 0 never checks */
export async function readWakeCheckMs(
  projectPath: string,
): Promise<{ ok: true; value: number } | { ok: false; error: string }> {
  const read = await readConfigCount(
    projectPath,
    "wake_check_minutes",
    DEFAULT_WAKE_CHECK_MINUTES,
  );
  return read.ok ? { ok: true, value: read.value * 60_000 } : read;
}

/** The tasks a worker started (a single untagged worker owns every task) */
export const ownTasks = (tasks: BackgroundState[], w: WakeWorker) =>
  tasks.filter((t) => (w.tagged ? t.worker === w.id : true));

const minutes = (ms: number) => `${Math.max(0, Math.round(ms / 60_000))} min`;

export class Wakes {
  private states = new Map<number, WorkerWaitState>();
  private readonly read: NonNullable<WakeDeps["read"]>;
  private readonly log: NonNullable<WakeDeps["log"]>;
  private readonly executor: typeof readRunpodConfig;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  /** `checkMs`: wake a worker whose tasks have run this long since its last iteration (0: never) */
  constructor(
    private readonly projectPath: string,
    private readonly checkMs: number,
    deps: WakeDeps = {},
  ) {
    this.read = deps.read ?? readBackground;
    this.log = deps.log ?? readLogFile;
    this.executor = deps.executor ?? readRunpodConfig;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? Bun.sleep;
  }

  private state(id: number): WorkerWaitState {
    let s = this.states.get(id);
    if (!s) {
      s = { parkedAt: null, checkedAt: null, previousStart: null };
      this.states.set(id, s);
    }
    return s;
  }

  /** Why `w` should run an iteration now, or null to keep waiting */
  reason(
    w: WakeWorker,
    tasks: BackgroundState[],
    hinted: boolean,
  ): WakeReason | null {
    if (hinted) return "hint";
    const own = ownTasks(tasks, w);
    if (own.some((t) => t.state !== "running" && !t.seen)) return "finished";
    const s = this.state(w.id);
    if (!own.some((t) => t.state === "running")) {
      if (s.parkedAt === null) return "ready";
      const parkedAt = s.parkedAt;
      const news = tasks.some(
        (t) =>
          t.result !== undefined && Date.parse(t.result.finished_at) > parkedAt,
      );
      const busy = tasks.some((t) => t.state === "running");
      return news || !busy ? "ready" : null;
    }
    const since = s.checkedAt ?? this.now();
    return this.checkMs > 0 && this.now() - since >= this.checkMs
      ? "check"
      : null;
  }

  /**
   * The workers to run this round. When none is ready, waits (polling the
   * task records) until one is, or until `stop` says the run is over: then [].
   */
  async ready<W extends WakeWorker>(
    workers: W[],
    options: {
      hinted: (id: number) => boolean;
      stop: () => boolean | Promise<boolean>;
      onWait?: (text: string) => void;
      pollMs?: number;
    },
  ): Promise<W[]> {
    let announced = false;
    while (true) {
      const tasks = await this.read(this.projectPath);
      const ready = workers.filter(
        (w) => this.reason(w, tasks, options.hinted(w.id)) !== null,
      );
      if (ready.length > 0 || workers.length === 0) return ready;
      if (!announced) {
        options.onWait?.(this.describeWait(tasks));
        announced = true;
      }
      if (await options.stop()) return [];
      await this.sleep(options.pollMs ?? DEFAULT_POLL_MS);
      if (await options.stop()) return [];
    }
  }

  private describeWait(tasks: BackgroundState[]): string {
    const running = tasks.filter((t) => t.state === "running");
    const list = running
      .map(
        (t) =>
          `${t.worker ? `worker ${t.worker}: ` : ""}${t.command} (${minutes(this.now() - Date.parse(t.started_at))})`,
      )
      .join("; ");
    return `Waiting for background work, no agent running: ${list || "nothing yet"}`;
  }

  /**
   * What the worker's prompt says about its tasks: how each one that ended
   * since it last heard went, with the end of its output, and what still
   * runs. Marks the ended ones as told. Null when it has no tasks to hear about.
   */
  async notes(w: WakeWorker): Promise<string | null> {
    const tasks = await this.read(this.projectPath);
    const notes = [
      await this.ownNote(w, tasks),
      this.othersNote(w, tasks),
      await this.capacityNote(tasks),
    ].filter((n): n is string => n !== null);
    return notes.length > 0 ? notes.join("\n\n") : null;
  }

  /** How the worker's own tasks went: each that ended since it last heard (marked as told), and those still running */
  private async ownNote(
    w: WakeWorker,
    tasks: BackgroundState[],
  ): Promise<string | null> {
    const own = ownTasks(tasks, w);
    const ended = own.filter((t) => t.state !== "running" && !t.seen);
    const running = own.filter((t) => t.state === "running");
    if (ended.length === 0 && running.length === 0) return null;
    const parts: string[] = [];
    for (const t of ended) {
      const how =
        t.state === "lost"
          ? "died without a result (killed, or the machine restarted)"
          : `exited with code ${t.result?.code}${t.result?.eval_id ? `, eval_id ${t.result.eval_id}` : ""}`;
      const tail = await tailBackgroundLog(t);
      parts.push(
        `- ${t.id} \`${t.command}\` ${how}. Output ends with:\n${tail ? indent(tail) : "    (no output)"}`,
      );
    }
    for (const t of running) {
      parts.push(
        `- ${t.id} \`${t.command}\` is still running (${minutes(this.now() - Date.parse(t.started_at))} so far; log ${t.log})`,
      );
    }
    await markSeen(
      this.projectPath,
      ended.map((t) => t.id),
    );
    return `Background work (started with --background):\n${parts.join("\n")}`;
  }

  /**
   * On a RunPod project: how many pods the work may use and how many are in
   * use, so an agent does not hold back an experiment for a GPU that is not
   * shared, or start one that only waits in the queue
   */
  private async capacityNote(tasks: BackgroundState[]): Promise<string | null> {
    const read = await this.executor(this.projectPath);
    if (!read.ok || !read.config) return null;
    const max = read.config.max_pods;
    const busy = tasks.filter((t) => t.state === "running").length;
    const free = max - busy;
    const now =
      free > 0
        ? `${free} more start${free === 1 ? "s" : ""} at once`
        : "a new one waits for a free pod";
    return `Machines: every eval and job runs on its own RunPod pod, at most ${max} at once; two evals never share a GPU. ${busy} background task${busy === 1 ? "" : "s"} running now, so ${now}.`;
  }

  /** What the other workers have running, so a worker does not start the same experiment */
  private othersNote(w: WakeWorker, tasks: BackgroundState[]): string | null {
    if (!w.tagged) return null;
    const others = tasks.filter(
      (t) =>
        t.state === "running" && t.worker !== undefined && t.worker !== w.id,
    );
    if (others.length === 0) return null;
    const lines = others.map(
      (t) =>
        `- worker ${t.worker}: \`${t.command}\` (${minutes(this.now() - Date.parse(t.started_at))} so far)`,
    );
    return `Other workers are running these; do not start the same experiment (read their candidate first if yours is close):\n${lines.join("\n")}`;
  }

  /** Where the worker's next judgement starts looking for its evals: its previous iteration's start, else this one's */
  windowStart(w: WakeWorker, startedAt: string): string {
    return this.state(w.id).previousStart ?? startedAt;
  }

  /** After the worker's iteration: park it when it left nothing running, started nothing and logged no experiment */
  async settle(w: WakeWorker, startedAt: string): Promise<void> {
    const s = this.state(w.id);
    s.previousStart = startedAt;
    const own = ownTasks(await this.read(this.projectPath), w);
    const running = own.some((t) => t.state === "running");
    const started = own.some((t) => t.started_at >= startedAt);
    const now = this.now();
    s.checkedAt = running ? now : null;
    const busy = running || started || (await this.loggedResult(w, startedAt));
    s.parkedAt = busy ? null : now;
  }

  /** Did the worker log an experiment since `startedAt` */
  private async loggedResult(w: WakeWorker, startedAt: string) {
    const events = await this.log(this.projectPath).catch(() => []);
    return events.some(
      (e) =>
        e.type === "experiment" &&
        typeof e.ts === "string" &&
        e.ts >= startedAt &&
        (!w.tagged || e.worker === w.id),
    );
  }
}

const indent = (text: string) =>
  text
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
