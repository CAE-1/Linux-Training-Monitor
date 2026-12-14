#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { atomicWrite, loadConfig, resolveFrom, stateDirectory } from "../lib/config.mjs";

const { configDir, spec } = loadConfig();
const stateDir = stateDirectory(configDir, spec);
const allowedStatuses = new Set([
  "healthy",
  "stage_progress",
  "progress_stalled",
  "artifact_inconsistent",
  "infrastructure_error",
  "unknown",
]);

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

let input = "";
for await (const chunk of process.stdin) input += chunk;
let verdict;
try {
  verdict = JSON.parse(input);
} catch {
  throw new Error("monitor verdict must be valid JSON");
}
if (!allowedStatuses.has(verdict.status)) throw new Error(`invalid monitor verdict status: ${verdict.status}`);
if (typeof verdict.notify !== "boolean") throw new Error("monitor verdict notify must be boolean");
if (typeof verdict.alert_key !== "string" || verdict.alert_key.length < 1 || verdict.alert_key.length > 240) {
  throw new Error("invalid alert_key");
}
if (typeof verdict.summary !== "string" || verdict.summary.length < 1 || verdict.summary.length > 800) {
  throw new Error("invalid summary");
}
if (verdict.notify && ["healthy", "stage_progress", "unknown"].includes(verdict.status)) {
  throw new Error("normal, progress, and unknown statuses cannot notify");
}

fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const outputFile = path.join(stateDir, "ai_monitor_latest.json");
const previous = readJson(outputFile, {});
const notificationEnabled = spec?.notification?.enabled === true;
const shouldNotify = notificationEnabled && verdict.notify && verdict.alert_key !== previous.last_notified_key;
let notification = {
  attempted: false,
  ok: null,
  reason: notificationEnabled ? "deduplicated_or_not_requested" : "notification_disabled",
};

if (shouldNotify) {
  const script = resolveFrom(configDir, spec?.notification?.script || "");
  if (!script) {
    notification = { attempted: false, ok: false, reason: "notification_script_missing" };
  } else {
    const projectName = spec?.project?.name || "training-monitor";
    const message = `[Training Monitor | ${projectName}] (${verdict.status}) ${verdict.summary} | state: ${path.join(stateDir, "latest.json")}`;
    const extraEnv = Object.fromEntries(
      Object.entries(spec?.notification?.env || {}).map(([k, v]) => [k, String(v)]),
    );
    const projectRoot = spec?.project?.root ? resolveFrom(configDir, spec.project.root) : "";
    const cwd = projectRoot && fs.existsSync(projectRoot) ? projectRoot : configDir;
    const run = spawnSync(script, [], {
      cwd,
      env: {
        ...process.env,
        ...extraEnv,
        MONITOR_STATE_DIR: stateDir,
        OPENCLAW_MONITOR_STATE: stateDir,
        MONITOR_VERDICT_JSON: JSON.stringify(verdict),
        MONITOR_PROJECT_NAME: projectName,
      },
      input: message,
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 64 * 1024,
    });
    notification = {
      attempted: true,
      ok: run.status === 0,
      exit_code: run.status,
      output: `${run.stdout || ""}${run.stderr || ""}`.trim().slice(0, 2000),
    };
  }
}

const record = {
  schema_version: 1,
  analyzed_at: new Date().toISOString(),
  status: verdict.status,
  notify: verdict.notify,
  alert_key: verdict.alert_key,
  summary: verdict.summary,
  evidence: Array.isArray(verdict.evidence)
    ? verdict.evidence.slice(0, 12).map(value => String(value).slice(0, 500))
    : [],
  notification,
  last_notified_key: shouldNotify && notification.ok
    ? verdict.alert_key
    : previous.last_notified_key || null,
};
atomicWrite(outputFile, `${JSON.stringify(record, null, 2)}\n`);
fs.appendFileSync(path.join(stateDir, "ai_monitor_history.jsonl"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
process.stdout.write(`${JSON.stringify({ ok: true, status: record.status, should_notify: shouldNotify, notification })}\n`);
