/**
 * The TUI - a live view of one project's run, with the same actions the CLI
 * and the MCP server have. It owns nothing: the run is a background process,
 * so quitting here leaves it running.
 */

import { useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  getResults,
  getStatus,
  type JobView,
  listJobs,
  type ResultsReport,
  readEvents,
  readOutput,
  resolveContract,
  type StatusReport,
  sendHint,
  startRun,
  stopJobById,
  stopRun,
  tailJob,
} from "../infrastructure/control/ops.ts";
import type { OutputLine } from "../infrastructure/control/run-store.ts";
import {
  readVerifierRecords,
  type VerifierRecord,
} from "../infrastructure/ralph/index.ts";
import type { RalphEvent } from "../infrastructure/ralph/templates.ts";
import { Box, Text, useApp, useInput } from "./ink.tsx";
import { colors } from "./theme/colors.ts";
import {
  activityLines,
  budgetLine,
  isLive,
  jobLines,
  keyHints,
  type Line,
  layoutLines,
  outputLines,
  resultLines,
  runBadge,
  setupLines,
  verifierLines,
} from "./view.ts";

const POLL_MS = 1500;

interface AppProps {
  projectPath: string;
  workers?: number;
  sandbox?: "docker" | "none";
}

interface Snapshot {
  status: StatusReport | null;
  results: ResultsReport | null;
  events: RalphEvent[];
  output: OutputLine[];
  jobs: JobView[];
  /** Per-check verifier results, from the runner's store outside the project */
  verifications: VerifierRecord[];
}

type Mode =
  | { kind: "normal" }
  | { kind: "hint"; text: string }
  | { kind: "confirm"; question: string; run: () => Promise<string> };

function Lines({
  lines,
  height,
  width,
  anchor = "bottom",
}: {
  lines: Line[];
  height: number;
  width: number;
  /** bottom: the newest rows win when there are more than fit; top: the first ones do */
  anchor?: "top" | "bottom";
}) {
  // Rows are laid out here, not by the renderer, so the count that fits is exact
  const rows = layoutLines(lines, width);
  const fits = Math.max(1, height);
  const shown = anchor === "top" ? rows.slice(0, fits) : rows.slice(-fits);
  return (
    <Box flexDirection="column">
      {shown.map((l, i) => (
        <Text
          key={i}
          color={l.color ?? colors.text}
          bold={l.bold}
          dimColor={l.dim}
          wrap="truncate"
        >
          {l.text || " "}
        </Text>
      ))}
    </Box>
  );
}

function Panel({
  title,
  children,
  width,
  flexGrow,
  height,
}: {
  title: string;
  children: React.ReactNode;
  width?: number;
  flexGrow?: number;
  height?: number;
}) {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={colors.border}
      paddingX={1}
      width={width}
      flexGrow={flexGrow}
      height={height}
      overflow="hidden"
    >
      <Text color={colors.accentCyan} bold>
        {title}
      </Text>
      {children}
    </Box>
  );
}

/** Everything the panels show, read in one go */
async function loadSnapshot(projectPath: string): Promise<Snapshot> {
  const [status, results, events, output, jobs, verifications] =
    await Promise.all([
      getStatus(projectPath),
      getResults(projectPath, 12),
      readEvents(projectPath, { limit: 200 }),
      readOutput(projectPath, 200),
      listJobs(projectPath),
      readVerifierRecords(projectPath, 5),
    ]);
  return { status, results, events, output, jobs, verifications };
}

export function App({ projectPath, workers, sandbox }: AppProps) {
  const { exit } = useApp();
  const { width, height } = useTerminalDimensions();
  const [snap, setSnap] = useState<Snapshot>({
    status: null,
    results: null,
    events: [],
    output: [],
    jobs: [],
    verifications: [],
  });
  const [mode, setMode] = useState<Mode>({ kind: "normal" });
  const [view, setView] = useState<"activity" | "output" | "job">("activity");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [maxIterations, setMaxIterations] = useState(10);
  const [selectedJob, setSelectedJob] = useState(0);
  const [jobLog, setJobLog] = useState<string[]>([]);
  const refreshing = useRef(false);

  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      setSnap(await loadSnapshot(projectPath));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      refreshing.current = false;
    }
  }, [projectPath]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const job = snap.jobs[Math.min(selectedJob, snap.jobs.length - 1)];
  const jobId = job?.id;

  // The job log follows the selected job while it is on screen
  useEffect(() => {
    if (view !== "job" || !jobId) return;
    let stopped = false;
    const load = async () => {
      const tail = await tailJob(projectPath, jobId, 200);
      if (!stopped) setJobLog(tail.ok ? tail.lines : [tail.error]);
    };
    void load();
    const timer = setInterval(() => void load(), 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [view, jobId, projectPath]);

  /** Run an action, show what it said, then refresh */
  const act = useCallback(
    async (label: string, run: () => Promise<string>) => {
      setBusy(label);
      setNotice(null);
      try {
        setNotice(await run());
      } catch (error) {
        setNotice(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(null);
        void refresh();
      }
    },
    [refresh],
  );

  const live = isLive(snap.status);
  const paused = snap.status?.run.state === "paused";

  useInput((input, key) => {
    if (mode.kind === "hint") {
      if (key.escape) return setMode({ kind: "normal" });
      if (key.return) {
        const text = mode.text.trim();
        setMode({ kind: "normal" });
        if (text) {
          void act("sending hint", async () => {
            const r = await sendHint(projectPath, text);
            return r.ok ? "Hint queued for the next iteration." : r.error;
          });
        }
        return;
      }
      if (key.backspace || key.delete) {
        return setMode({ kind: "hint", text: mode.text.slice(0, -1) });
      }
      if (input && !key.ctrl && !key.meta) {
        setMode({ kind: "hint", text: mode.text + input });
      }
      return;
    }

    if (mode.kind === "confirm") {
      const run = mode.run;
      setMode({ kind: "normal" });
      if (input === "y" || input === "Y") void act("working", run);
      return;
    }

    if (busy) return;
    if (key.escape) return setNotice(null);
    if (input === "q" || (key.ctrl && input === "c")) return exit();

    if (input === "s") {
      if (live) {
        return setMode({
          kind: "confirm",
          question: "Stop the run? (y/n)",
          run: async () => {
            const r = await stopRun(projectPath);
            return r.ok
              ? `Run stopped (${r.run.end_reason ?? "ended"}); the report is written.`
              : r.error;
          },
        });
      }
      return setMode({
        kind: "confirm",
        question: `Start a run of up to ${maxIterations} iterations? It spends money. (y/n)`,
        run: async () => {
          const r = await startRun(projectPath, {
            maxIterations,
            ...(workers ? { workers } : {}),
            ...(sandbox ? { sandbox } : {}),
          });
          return r.ok ? `Run started (pid ${r.run.pid}).` : r.error;
        },
      });
    }

    if (!live && (input === "+" || input === "=")) {
      return setMaxIterations((n) => Math.min(999, n + 1));
    }
    if (!live && input === "-") {
      return setMaxIterations((n) => Math.max(1, n - 1));
    }

    if (input === "h" && live) return setMode({ kind: "hint", text: "" });

    if (paused && (input === "r" || input === "x")) {
      const decision = input === "r" ? "relock" : "stop";
      return setMode({
        kind: "confirm",
        question:
          decision === "relock"
            ? "Re-lock the eval files as they are now and continue? (y/n)"
            : "End the run because the eval files changed? (y/n)",
        run: async () => {
          const r = await resolveContract(projectPath, decision);
          return r.ok ? `Decision sent: ${decision}.` : r.error;
        },
      });
    }

    if (input === "o") {
      return setView((v) => (v === "activity" ? "output" : "activity"));
    }

    if (snap.jobs.length > 0) {
      if (key.upArrow) return setSelectedJob((i) => Math.max(0, i - 1));
      if (key.downArrow) {
        return setSelectedJob((i) => Math.min(snap.jobs.length - 1, i + 1));
      }
      if (input === "w" && job) {
        return setView((v) => (v === "job" ? "activity" : "job"));
      }
      if (input === "t" && job) {
        return setMode({
          kind: "confirm",
          question: `Stop training job ${job.id}? (y/n)`,
          run: async () => {
            const r = await stopJobById(projectPath, job.id);
            return r.ok ? `Stop requested for ${job.id}.` : r.error;
          },
        });
      }
    }
  });

  const status = snap.status;
  const badge = runBadge(status);
  const showSetup = status !== null && !status.setup.ready && !live;
  // The checklist is prose and gets more room than the results table
  const leftWidth = showSetup
    ? Math.max(40, Math.floor(width * 0.6))
    : Math.max(36, Math.min(64, Math.floor(width * 0.42)));
  // Inside a panel: two border columns and two of padding
  const leftText = leftWidth - 4;
  const rightText = Math.max(10, width - leftWidth - 4);
  const jobsHeight = Math.min(7, Math.max(1, snap.jobs.length) + 3);
  // header 2, footer 3, panel borders and titles
  const bodyHeight = Math.max(6, height - 5);
  const leftBody = bodyHeight - jobsHeight - 3;
  const rightBody = bodyHeight - 3;

  const rightTitle =
    view === "activity"
      ? "Research log"
      : view === "output"
        ? "Agent output"
        : `Job log · ${job?.id ?? ""}`;
  const rightLines: Line[] =
    view === "activity"
      ? activityLines(snap.events)
      : view === "output"
        ? outputLines(snap.output)
        : jobLog.map((text) => ({ text }));

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
        <Text wrap="truncate">
          <Text color={colors.accentPurple} bold>
            ml-ralph
          </Text>
          <Text color={colors.textSecondary}>
            {" "}
            {projectPath.split("/").filter(Boolean).pop() ?? projectPath}
          </Text>
        </Text>
        <Text color={colors.textSecondary} wrap="truncate">
          {budgetLine(status)}
        </Text>
      </Box>
      <Box flexDirection="row" paddingX={1}>
        <Text color={badge.color} bold wrap="truncate">
          {badge.text}
          {status?.phase ? `  ${status.phase}` : ""}
          {status?.run.pending_hints
            ? `  ${status.run.pending_hints} hint(s) queued`
            : ""}
          {!live ? `   next run: ${maxIterations} iterations` : ""}
        </Text>
      </Box>

      <Box flexDirection="row" height={bodyHeight}>
        <Box flexDirection="column" width={leftWidth}>
          <Panel
            title={showSetup ? "Setup" : "Results (runner-verified)"}
            height={bodyHeight - jobsHeight}
          >
            <Lines
              lines={
                showSetup && status
                  ? setupLines(status)
                  : [
                      ...resultLines(snap.results),
                      ...verifierLines(snap.verifications),
                    ]
              }
              height={leftBody}
              width={leftText}
              anchor="top"
            />
          </Panel>
          <Panel title="Training jobs" height={jobsHeight}>
            <Lines
              lines={jobLines(snap.jobs, selectedJob)}
              height={jobsHeight - 3}
              width={leftText}
            />
          </Panel>
        </Box>
        <Panel title={rightTitle} flexGrow={1} height={bodyHeight}>
          <Lines
            lines={
              rightLines.length > 0
                ? rightLines
                : [{ text: "nothing yet", color: colors.textMuted }]
            }
            height={rightBody}
            width={rightText}
          />
        </Panel>
      </Box>

      <Box flexDirection="column" paddingX={1}>
        <Text
          color={
            mode.kind === "normal" ? colors.accentYellow : colors.accentCyan
          }
          wrap="truncate"
        >
          {mode.kind === "hint"
            ? `Hint (Enter to send, Esc to cancel): ${mode.text}█`
            : mode.kind === "confirm"
              ? mode.question
              : busy
                ? `${busy}…`
                : (notice ??
                  (paused
                    ? `Paused: ${status?.run.contract_change?.changes ?? "a locked eval file changed"}`
                    : (status?.next_step ?? "")))}
        </Text>
        <Text color={colors.textMuted} wrap="truncate">
          {keyHints(status, snap.jobs.length, view)}
        </Text>
      </Box>
    </Box>
  );
}
