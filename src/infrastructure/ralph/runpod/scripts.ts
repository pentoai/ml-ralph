/**
 * Shell scripts that run on a pod (as root): the bootstrap that installs the
 * other two, `ml-ralph-run` (runs one command and records its pid) and
 * `ml-ralph-watchdog` (stops the pod once no command has run for a while).
 */

/** Where projects are mirrored: on the volume, so a stopped pod keeps its copy */
const MIRROR_ROOT = "/workspace/ml-ralph-mirror";
const VENV = "/workspace/ml-ralph-venv";
const EXEC_DIR = "/tmp/ml-ralph-exec";
/** ML_RALPH_CACHE_DIR on a pod: on the volume, so it outlives a stop */
const CACHE_DIR = "/workspace/ml-ralph-cache";
const CACHE_ENV = "ML_RALPH_CACHE_DIR";

/** The line ml-ralph-run prints on stderr after the command: how much of the pod it used */
export const POD_USAGE_PREFIX = "[pod-usage] ";

/**
 * ml-ralph-run <token> <cwd> [KEY=VALUE...] -- <command...>
 *
 * Samples the GPU (nvidia-smi) every 5 seconds while the command runs and
 * reads the container's CPU time (cgroup v2) before and after, then prints
 * one POD_USAGE_PREFIX line of JSON on stderr, so an agent sees whether its
 * code kept the GPU and the CPUs it pays for busy. Without the cgroup files
 * the CPU figures fall back to the load average and nproc.
 */
const RUN = `#!/bin/bash
token=$1; cwd=$2; shift 2
envs=()
while [ $# -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
shift
mkdir -p ${EXEC_DIR}
cd "$cwd" || { echo "ml-ralph-run: no directory $cwd on the pod" >&2; exit 127; }
export PATH=${VENV}/bin:$PATH
export ${CACHE_ENV}=${CACHE_DIR}; mkdir -p ${CACHE_DIR}
for kv in "\${envs[@]}"; do export "$kv"; done
cpu_us() { awk '/^usage_usec/ {print $2}' /sys/fs/cgroup/cpu.stat 2>/dev/null; }
usage=${EXEC_DIR}/$token.usage; : > "$usage"
start=$(date +%s); cpu0=$(cpu_us)
setsid "$@" < /dev/null &
child=$!
echo $child > ${EXEC_DIR}/$token.pid
( while sleep 5; do
    g=$(nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null | head -1 | tr -d ' ')
    echo "\${g:-,,},$(cut -d' ' -f1 /proc/loadavg)" >> "$usage"
  done ) > /dev/null 2>&1 < /dev/null &
sampler=$!
trap 'kill -TERM -- -$child 2>/dev/null' TERM INT HUP
wait $child; code=$?
while kill -0 $child 2>/dev/null; do wait $child; code=$?; done
kill $sampler 2>/dev/null
cpus=$(awk '$1 != "max" && $2 > 0 { printf "%.1f", $1 / $2 }' /sys/fs/cgroup/cpu.max 2>/dev/null)
awk -F, -v wall=$(( $(date +%s) - start )) -v c0="$cpu0" -v c1="$(cpu_us)" -v cpus="\${cpus:-$(nproc)}" '
  $1 ~ /^[0-9.]+$/ { g++; u += $1; if ($1 > um) um = $1; if ($2 > mp) mp = $2; mt = $3 }
  $4 ~ /^[0-9.]+$/ { c++; l += $4 }
  END {
    busy = (c0 != "" && c1 != "" && wall > 0) ? (c1 - c0) / 1e6 / wall : (c ? l / c : 0)
    printf "${POD_USAGE_PREFIX}{\\"wall_s\\":%d,\\"gpu_util_mean\\":%.1f,\\"gpu_util_max\\":%d,\\"gpu_mem_peak_mib\\":%d,\\"gpu_mem_total_mib\\":%d,\\"cpu_load_mean\\":%.1f,\\"vcpus\\":%.1f}\\n", wall, g ? u / g : 0, um, mp, mt, busy, cpus
  }
' "$usage" >&2
rm -f "$usage" ${EXEC_DIR}/$token.pid; touch ${EXEC_DIR}/last-active
exit $code
`;

/** ml-ralph-watchdog <idle minutes>: the pod stops itself, even when the machine that leased it is gone */
const WATCHDOG = `#!/bin/bash
idle=$1; log=/workspace/ml-ralph-watchdog.log
mkdir -p ${EXEC_DIR}; touch ${EXEC_DIR}/last-active
while IFS= read -r -d '' kv; do
  case "$kv" in RUNPOD_POD_ID=*|RUNPOD_API_KEY=*) export "$kv" ;; esac
done < /proc/1/environ
while sleep 30; do
  busy=0
  for f in ${EXEC_DIR}/*.pid; do
    [ -e "$f" ] || continue
    if kill -0 "$(cat "$f")" 2>/dev/null; then busy=1; else rm -f "$f"; fi
  done
  if [ $busy = 1 ]; then touch ${EXEC_DIR}/last-active; continue; fi
  age=$(( $(date +%s) - $(stat -c %Y ${EXEC_DIR}/last-active) ))
  [ $age -lt $((idle * 60)) ] && continue
  echo "$(date -u +%FT%TZ) idle for \${age}s: stopping pod $RUNPOD_POD_ID" >> $log
  if command -v runpodctl >/dev/null && runpodctl stop pod "$RUNPOD_POD_ID" >> $log 2>&1; then sleep 300; continue; fi
  curl -s https://api.runpod.io/graphql -H "Content-Type: application/json" \\
    -H "Authorization: Bearer $RUNPOD_API_KEY" \\
    -d "{\\"query\\":\\"mutation { podStop(input: {podId: \\\\\\"$RUNPOD_POD_ID\\\\\\"}) { id } }\\"}" >> $log 2>&1
  echo >> $log; sleep 300
done
`;

/** ml-ralph-setup <project dir> [setup command]: install the project's requirements once per change */
const SETUP = `#!/bin/bash
cd "$1" || exit 1
marker=${VENV}/.ml-ralph-setup
hash=$( (cat requirements.txt 2>/dev/null; echo "$2") | sha256sum | cut -c1-16)
[ "$(cat $marker 2>/dev/null)" = "$hash" ] && exit 0
export PATH=${VENV}/bin:$PATH
if [ -n "$2" ]; then bash -c "$2" || exit 1
elif [ -f requirements.txt ]; then pip install -q -r requirements.txt || exit 1
fi
echo "$hash" > $marker
`;

// Written beside and renamed: a running watchdog keeps reading its old file
const install = (name: string, body: string) =>
  `cat > /usr/local/bin/${name}.new <<'ML_RALPH_EOF'\n${body}ML_RALPH_EOF\nchmod 755 /usr/local/bin/${name}.new && mv -f /usr/local/bin/${name}.new /usr/local/bin/${name}\n`;

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Bootstrap, run on every lease (idempotent and quick when nothing changed):
 * rsync, the three scripts, the watchdog, the venv and the project's mirror
 * link at its local absolute path.
 */
export function bootstrapScript(
  idleMinutes: number,
  projectPath: string,
): string {
  const mirror = `${MIRROR_ROOT}${projectPath}`;
  return [
    "set -e",
    "export DEBIAN_FRONTEND=noninteractive",
    "command -v rsync >/dev/null || { apt-get update -qq && apt-get install -y -qq rsync >/dev/null; }",
    install("ml-ralph-run", RUN),
    install("ml-ralph-watchdog", WATCHDOG),
    install("ml-ralph-setup", SETUP),
    `mkdir -p ${EXEC_DIR} && touch ${EXEC_DIR}/last-active`,
    // Only the watchdog goes to the background, with no file open on this SSH session (else ssh waits for it)
    `if ! pgrep -f ml-ralph-watchdog >/dev/null; then setsid nohup /usr/local/bin/ml-ralph-watchdog ${idleMinutes} >/dev/null 2>&1 < /dev/null & fi`,
    `[ -x ${VENV}/bin/python ] || python3 -m venv --system-site-packages ${VENV}`,
    `mkdir -p ${quote(mirror)} "$(dirname ${quote(projectPath)})"`,
    `[ -L ${quote(projectPath)} ] || { rm -rf ${quote(projectPath)}; ln -s ${quote(mirror)} ${quote(projectPath)}; }`,
    "",
  ].join("\n");
}

/** The remote command line that runs `argv` in `cwd` with `env` */
export function runCommandLine(
  token: string,
  cwd: string,
  env: Record<string, string>,
  argv: string[],
): string {
  return [
    "ml-ralph-run",
    token,
    cwd,
    ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
    "--",
    ...argv,
  ]
    .map(quote)
    .join(" ");
}

/** Kill the process group of the command `token` started, if it still runs */
export const killCommandLine = (token: string) =>
  `f=${EXEC_DIR}/${quote(token)}.pid; [ -f "$f" ] && kill -TERM -- -"$(cat "$f")" 2>/dev/null; true`;

export const setupCommandLine = (projectPath: string, setup?: string) =>
  ["ml-ralph-setup", projectPath, setup ?? ""].map(quote).join(" ");

export const shellQuote = quote;
