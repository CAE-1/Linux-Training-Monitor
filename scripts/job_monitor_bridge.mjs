#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  atomicWrite,
  loadConfig,
  repositoryRoot,
  resolveFrom,
  stateDirectory,
} from "../lib/config.mjs";

const root = repositoryRoot(import.meta.url);
const { configFile, configDir, spec } = loadConfig();
const stateDir = stateDirectory(configDir, spec);
const snapshotScript = path.join(root, "scripts/job_monitor_snapshot.mjs");
const targetsFile = resolveFrom(configDir, spec.targets_file || "targets.tsv");

fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function runProgressProbe() {
  const probe = spec.progress_probe || {};
  if (probe.enabled !== true) return null;
  if (!Array.isArray(probe.command) || probe.command.length === 0) {
    return { ok: false, error: "progress_probe.command must be a non-empty array" };
  }
  const command = [...probe.command].map(String);
  command[0] = resolveFrom(configDir, command[0]);
  const projectRoot = spec?.project?.root ? resolveFrom(configDir, spec.project.root) : "";
  const cwd = projectRoot && fs.existsSync(projectRoot) ? projectRoot : configDir;
  const run = spawnSync(command[0], command.slice(1), {
    cwd,
    env: {
      ...process.env,
      TRAINING_MONITOR_CONFIG: configFile,
      TRAINING_MONITOR_TARGETS_FILE: targetsFile,
      TRAINING_MONITOR_PROJECT_ROOT: projectRoot,
      OPENCLAW_MONITOR_CONFIG: configFile,
      OPENCLAW_MONITOR_TARGETS_FILE: targetsFile,
      OPENCLAW_MONITOR_PROJECT_ROOT: projectRoot,
      ...Object.fromEntries(Object.entries(probe.env || {}).map(([key, value]) => [key, String(value)])),
    },
    encoding: "utf8",
    timeout: Number(probe.timeout_seconds || 120) * 1000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const output = `${run.stdout || ""}`.trim();
  if (run.status !== 0) {
    return {
      ok: false,
      error: run.error?.message || `progress probe exited ${run.status}`,
      stderr: `${run.stderr || ""}`.trim().slice(0, 2000),
    };
  }
  try {
    return JSON.parse(output);
  } catch (error) {
    return { ok: false, error: `progress probe returned invalid JSON: ${error.message}` };
  }
}

function normalizeSnapshot(raw, progress) {
  let section = "";
  const normalized = [];
  for (const sourceLine of raw.split(/\r?\n/)) {
    const line = sourceLine.trimEnd();
    if (!line || line.startsWith("snapshot_at=")) continue;
    if (line.startsWith("=====")) {
      normalized.push(line);
      section = "target";
      continue;
    }
    if (line.startsWith("-- ")) {
      section = line;
      normalized.push(line);
      continue;
    }
    if (line.startsWith("host=")) {
      normalized.push(line.replace(/ uptime=.*/, ""));
      continue;
    }
    if (section === "-- gpu --" && /^\d+\s*,/.test(line)) {
      const fields = line.split(",").map(value => value.trim());
      const util = Number(fields.at(-3));
      const used = Number(fields.at(-2));
      normalized.push(`${fields[0]},${fields[1]},${util >= 5 || used >= 1024 ? "busy" : "idle"}`);
      continue;
    }
    if (section === "-- relevant processes --" && /^\s*\d+\s+\S+\s+/.test(sourceLine)) {
      normalized.push(sourceLine.trim().split(/\s+/).slice(4).join(" "));
      continue;
    }
    if (section === "-- storage --") continue;
    if (section === "-- queued and running --") {
      normalized.push(line.replace(/elapsed=[^|]+/g, "elapsed=*").replace(/left=[^|]+/g, "left=*"));
      continue;
    }
    if (section === "-- terminal in recent window --" && line.includes("|")) {
      const fields = line.split("|");
      normalized.push([fields[0], fields[1], fields[2], fields[4]].join("|"));
      continue;
    }
    normalized.push(line);
  }
  if (progress) {
    normalized.push(`progress_material=${JSON.stringify(progress.material ?? progress.status ?? progress)}`);
  }
  return normalized.join("\n");
}

const startedAt = new Date().toISOString();
const snapshot = spawnSync(process.execPath, [snapshotScript, "--config", configFile], {
  cwd: root,
  env: process.env,
  encoding: "utf8",
  timeout: 180_000,
  maxBuffer: 8 * 1024 * 1024,
});
const raw = `${snapshot.stdout || ""}${snapshot.stderr ? `\n[stderr]\n${snapshot.stderr}` : ""}`.trim();
const progress = runProgressProbe();
const normalized = normalizeSnapshot(raw, progress);
const materialHash = sha256(normalized);
const targets = fs.existsSync(targetsFile) ? fs.readFileSync(targetsFile, "utf8") : "";
const configHash = sha256(`${JSON.stringify(spec)}\n${targets}`);
const previous = readJson(path.join(stateDir, "latest.json"), {});
const probeOk = snapshot.status === 0 && (progress === null || progress.ok !== false);
const consecutiveFailures = probeOk ? 0 : Number(previous.consecutive_failures || 0) + 1;

const eventType = !previous.event_id
  ? "baseline"
  : previous.material_hash !== materialHash
    ? "status_changed"
    : previous.config_hash !== configHash
      ? "monitor_config_changed"
      : null;
const eventId = eventType
  ? `${Date.now()}-${materialHash.slice(0, 12)}`
  : previous.event_id || `${Date.now()}-${materialHash.slice(0, 12)}`;

const latest = {
  schema_version: 1,
  checked_at: startedAt,
  completed_at: new Date().toISOString(),
  probe_exit_code: snapshot.status,
  probe_signal: snapshot.signal,
  probe_error: snapshot.error?.message || null,
  probe_ok: probeOk,
  consecutive_failures: consecutiveFailures,
  event_id: eventId,
  event_type: eventType,
  material_changed: Boolean(eventType),
  material_hash: materialHash,
  previous_material_hash: previous.material_hash || null,
  config_hash: configHash,
  config_file: configFile,
  targets_file: targetsFile,
  project_phase: spec?.project?.current_phase || null,
  project_objective: spec?.project?.objective || null,
  normalized_summary: normalized,
  raw_snapshot: raw,
  progress,
};

if (eventType) {
  const event = {
    event_id: eventId,
    type: eventType,
    detected_at: latest.completed_at,
    material_hash: materialHash,
    previous_material_hash: previous.material_hash || null,
    config_hash: configHash,
    project_phase: latest.project_phase,
    normalized_summary: normalized,
    progress_material: progress?.material ?? null,
  };
  fs.appendFileSync(path.join(stateDir, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });
  atomicWrite(path.join(stateDir, "pending_event.json"), `${JSON.stringify(event, null, 2)}\n`);
}

latest.notification = {
  attempted: false,
  reason: spec?.ai?.enabled === true ? "delegated_to_analyzer" : "analyzer_disabled",
};
atomicWrite(path.join(stateDir, "latest.json"), `${JSON.stringify(latest, null, 2)}\n`);
atomicWrite(
  path.join(stateDir, "latest.txt"),
  `${raw}${progress ? `\n===== PROJECT PROGRESS =====\n${JSON.stringify(progress, null, 2)}` : ""}\n`,
);

process.stdout.write(
  `${JSON.stringify({
    ok: probeOk,
    checked_at: latest.completed_at,
    changed: Boolean(eventType),
    event_type: eventType,
    event_id: eventId,
    consecutive_failures: consecutiveFailures,
    state_dir: stateDir,
  })}\n`,
);
process.exit(snapshot.status === 0 ? 0 : 1);
