#!/usr/bin/env bash

set -euo pipefail

run_root=${EXAMPLE_RUN_ROOT:?Set EXAMPLE_RUN_ROOT in progress_probe.env}
step_file=${EXAMPLE_STEP_FILE:-${run_root}/global_step.txt}
checkpoint_file=${EXAMPLE_CHECKPOINT_FILE:-${run_root}/checkpoint.pt}
complete_marker=${EXAMPLE_COMPLETE_MARKER:-${run_root}/.complete}

node - "${step_file}" "${checkpoint_file}" "${complete_marker}" <<'NODE'
const fs = require("node:fs");
const [stepFile, checkpointFile, completeMarker] = process.argv.slice(2);
const exists = file => fs.existsSync(file);
let step = null;
try { step = Number(fs.readFileSync(stepFile, "utf8").trim()); } catch {}
const checkpoint = exists(checkpointFile);
const complete = exists(completeMarker);
process.stdout.write(JSON.stringify({
  ok: true,
  material: {
    status: complete ? "complete" : Number.isFinite(step) ? "running" : "not_started",
    checkpoint_exists: checkpoint,
    completion_marker_exists: complete,
  },
  details: {
    global_step: Number.isFinite(step) ? step : null,
    observed_at: new Date().toISOString(),
  },
}));
NODE
