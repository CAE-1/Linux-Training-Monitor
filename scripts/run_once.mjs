#!/usr/bin/env node

import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig, repositoryRoot } from "../lib/config.mjs";

const root = repositoryRoot(import.meta.url);
const { configFile, spec } = loadConfig();

const bridge = spawnSync(process.execPath, [path.join(root, "scripts/job_monitor_bridge.mjs"), "--config", configFile], {
  cwd: root,
  env: process.env,
  encoding: "utf8",
  timeout: 240_000,
  maxBuffer: 4 * 1024 * 1024,
});

const bridgeResult = (() => {
  try {
    return JSON.parse((bridge.stdout || "").trim());
  } catch {
    return { ok: bridge.status === 0, raw: `${bridge.stdout || ""}${bridge.stderr || ""}`.trim() };
  }
})();

let analysisResult = { skipped: true, reason: "ai_disabled" };
if (spec?.ai?.enabled === true) {
  const mode = String(spec?.ai?.mode || "rules").toLowerCase();
  if (mode === "openclaw") {
    analysisResult = { skipped: true, reason: "delegated_to_openclaw_cron" };
  } else {
    const check = spawnSync(process.execPath, [path.join(root, "scripts/run_ai_check.mjs"), "--config", configFile], {
      cwd: root,
      env: process.env,
      encoding: "utf8",
      timeout: Number(spec?.ai?.timeout_seconds || 120) * 1000 + 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (check.status !== 0) {
      process.stderr.write(`Analyzer failed: ${`${check.stderr || check.stdout || ""}`.trim()}\n`);
      process.exit(check.status || 1);
    }
    try {
      analysisResult = JSON.parse((check.stdout || "").trim());
    } catch {
      analysisResult = { raw: (check.stdout || "").trim() };
    }
  }
}

process.stdout.write(`${JSON.stringify({ snapshot: bridgeResult, analysis: analysisResult }, null, 2)}\n`);
process.exit(bridge.status === 0 ? 0 : 1);
