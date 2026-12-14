#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { loadConfig, stateDirectory } from "../lib/config.mjs";

const { configDir, spec } = loadConfig();
const stateDir = stateDirectory(configDir, spec);

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function compactTargets(summary = "") {
  const targets = [];
  let current = null;
  let section = "";
  for (const rawLine of summary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("=====")) {
      current = {
        heading: line.replace(/^===== | =====$/g, ""),
        reachable: true,
        gpu_busy: 0,
        gpu_idle: 0,
        commands: [],
      };
      targets.push(current);
      section = "";
      continue;
    }
    if (!current) continue;
    if (line.startsWith("-- ")) {
      section = line;
      continue;
    }
    if (line.startsWith("UNREACHABLE")) current.reachable = false;
    if (section === "-- gpu --" && /,busy$/.test(line)) current.gpu_busy += 1;
    if (section === "-- gpu --" && /,idle$/.test(line)) current.gpu_idle += 1;
    if (section === "-- relevant processes --" && line && line !== "none" && current.commands.length < 8) {
      current.commands.push(line.slice(0, 300));
    }
    if (section === "-- queued and running --" && line && line !== "none" && current.commands.length < 8) {
      current.commands.push(line.slice(0, 300));
    }
  }
  return targets;
}

function compactProgress(progress) {
  if (!progress) return null;
  const encoded = JSON.stringify(progress);
  if (encoded.length <= 30_000) return progress;
  return {
    truncated: true,
    material: progress.material ?? null,
    summary: progress.summary ?? null,
    error: progress.error ?? null,
  };
}

const latest = readJson(path.join(stateDir, "latest.json"), {});
const previous = readJson(path.join(stateDir, "ai_monitor_latest.json"), null);
process.stdout.write(
  `${JSON.stringify(
    {
      schema_version: 1,
      checked_at: latest.checked_at || null,
      event_id: latest.event_id || null,
      event_type: latest.event_type || null,
      probe_ok: latest.probe_ok ?? latest.probe_exit_code === 0,
      consecutive_failures: Number(latest.consecutive_failures || 0),
      project: spec.project || {},
      expected_workloads: spec.expected_workloads || [],
      authority: spec.authority || {},
      progress: compactProgress(latest.progress),
      targets: compactTargets(latest.normalized_summary || ""),
      previous_verdict: previous,
    },
    null,
    2,
  )}\n`,
);
