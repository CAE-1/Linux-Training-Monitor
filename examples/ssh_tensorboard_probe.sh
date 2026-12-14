#!/usr/bin/env bash

set -euo pipefail

# Generic read-only SSH progress probe for TensorBoard events, logs, checkpoints, and completion markers.
# Works with any SSH target defined in targets.tsv (no cloud/platform vendor lock-in).
#
# Required env:
#   PROBE_REMOTE_RUN_DIR   - Remote directory containing training logs / TensorBoard events / checkpoints
#
# Optional env:
#   PROBE_TARGET_NAME      - Target name from targets.tsv (defaults to first ssh target)
#   PROBE_STALL_MINUTES    - Minutes without new log/TensorBoard updates before reporting progress_stalled (default: 20)
#   PROBE_CHECKPOINT_GLOB  - Relative glob under PROBE_REMOTE_RUN_DIR (default: checkpoints/*)
#   PROBE_COMPLETE_MARKER  - Relative path to completion marker file (default: .complete)
#   PROBE_REMOTE_PYTHON    - Remote Python binary (default: python3)
#   PROBE_SSH_TIMEOUT      - SSH connect timeout seconds (default: 20)

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

exec node --input-type=module - "${script_dir}" <<'NODE'
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const examplesDir = process.argv[2];
const configMod = await import(pathToFileURL(path.resolve(examplesDir, "../lib/config.mjs")).href);
const targetsFile =
  process.env.PROBE_TARGETS_FILE ||
  process.env.TRAINING_MONITOR_TARGETS_FILE ||
  process.env.OPENCLAW_MONITOR_TARGETS_FILE;

if (!targetsFile) {
  process.stdout.write(JSON.stringify({ ok: false, error: "TRAINING_MONITOR_TARGETS_FILE is not set" }) + "\n");
  process.exit(1);
}

const remoteRunDir = process.env.PROBE_REMOTE_RUN_DIR;
if (!remoteRunDir) {
  process.stdout.write(JSON.stringify({ ok: false, error: "PROBE_REMOTE_RUN_DIR is not set" }) + "\n");
  process.exit(1);
}

const targetName = process.env.PROBE_TARGET_NAME || "";
const stallMinutes = Number(process.env.PROBE_STALL_MINUTES || 20);
const checkpointGlob = process.env.PROBE_CHECKPOINT_GLOB || "checkpoints/*";
const completeMarker = process.env.PROBE_COMPLETE_MARKER || ".complete";
const remotePython = process.env.PROBE_REMOTE_PYTHON || "python3";
const sshTimeout = Number(process.env.PROBE_SSH_TIMEOUT || 20);

const targets = configMod.parseTargetsFile(targetsFile).filter(t => ["ssh", "gpu", "notebook"].includes(t.kind));
const candidates = targetName ? targets.filter(t => t.name === targetName) : targets;

const REMOTE_PY = String.raw`
import glob, json, os, sys, time
from pathlib import Path

run_dir = Path(sys.argv[1])
stall_seconds = int(sys.argv[2]) * 60
ckpt_glob = sys.argv[3]
marker_rel = sys.argv[4]
now = time.time()

if not run_dir.exists():
    print(json.dumps({"ok": True, "material": {"status": "not_started", "run_dir_exists": False}, "details": {"run_dir": str(run_dir)}}))
    sys.exit(0)

marker_path = run_dir / marker_rel
marker_exists = marker_path.exists()

ckpt_matches = sorted(glob.glob(str(run_dir / ckpt_glob)))
latest_ckpt = None
if ckpt_matches:
    newest_ckpt = max(ckpt_matches, key=lambda p: os.path.getmtime(p))
    latest_ckpt = {
        "path": os.path.relpath(newest_ckpt, run_dir),
        "age_seconds": max(0, int(now - os.path.getmtime(newest_ckpt))),
    }

tb_files = sorted(run_dir.rglob("events.out.tfevents*"))
log_files = sorted(run_dir.rglob("*.log"))
step = None
last_age = None
source = None

if tb_files:
    newest_tb = max(tb_files, key=lambda p: p.stat().st_mtime)
    last_age = max(0, int(now - newest_tb.stat().st_mtime))
    source = str(newest_tb.relative_to(run_dir))
    try:
        from tensorboard.backend.event_processing.event_accumulator import EventAccumulator
        acc = EventAccumulator(str(newest_tb.parent), size_guidance={"scalars": 0}).Reload()
        rows = []
        for tag in acc.Tags().get("scalars", []):
            rows.extend((e.step, e.wall_time) for e in acc.Scalars(tag))
        if rows:
            max_step, wall_time = max(rows)
            step = int(max_step)
            last_age = max(0, int(now - float(wall_time)))
    except Exception:
        pass
elif log_files:
    newest_log = max(log_files, key=lambda p: p.stat().st_mtime)
    last_age = max(0, int(now - newest_log.stat().st_mtime))
    source = str(newest_log.relative_to(run_dir))

if marker_exists:
    status = "complete"
elif isinstance(last_age, int) and last_age > stall_seconds:
    status = "progress_stalled"
elif isinstance(last_age, int) or ckpt_matches:
    status = "running"
else:
    status = "not_started"

print(json.dumps({
    "ok": True,
    "material": {
        "status": status,
        "completion_marker": marker_exists,
        "checkpoint_count": len(ckpt_matches),
    },
    "details": {
        "run_dir": str(run_dir),
        "global_step": step,
        "last_update_age_seconds": last_age,
        "stall_threshold_seconds": stall_seconds,
        "latest_signal": source,
        "latest_checkpoint": latest_ckpt,
        "observed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
    },
}, ensure_ascii=False))
`;

for (const target of candidates) {
  const sshArgs = [
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${sshTimeout}`,
    "-o", "ConnectionAttempts=1",
    "-o", "ServerAliveInterval=10",
    "-o", "ServerAliveCountMax=2",
    "-o", "StrictHostKeyChecking=accept-new",
  ];
  if (target.port) sshArgs.push("-p", target.port);
  if (target.identityFile) sshArgs.push("-i", target.identityFile);
  const destination = target.user ? `${target.user}@${target.host}` : target.host;
  sshArgs.push(destination, remotePython, "-", remoteRunDir, String(stallMinutes), checkpointGlob, completeMarker);

  const run = spawnSync("ssh", sshArgs, {
    input: REMOTE_PY,
    encoding: "utf8",
    timeout: (sshTimeout + 25) * 1000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const out = `${run.stdout || ""}`.trim();
  if (run.status === 0 && out.startsWith("{")) {
    process.stdout.write(`${out}\n`);
    process.exit(0);
  }
}

process.stdout.write(
  JSON.stringify({
    ok: false,
    material: { status: "unreachable" },
    error: "no configured SSH target reachable for progress probe",
  }) + "\n",
);
process.exit(0);
NODE
