#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { loadConfig, repositoryRoot, resolveFrom } from "../lib/config.mjs";

const root = repositoryRoot(import.meta.url);
const { configFile, configDir, spec } = loadConfig();
const promptFile = resolveFrom(configDir, spec?.ai?.prompt_file || "monitor_prompt.md");
const projectPrompt = fs.readFileSync(promptFile, "utf8").trim();
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const contextCommand = `node ${shellQuote(path.join(root, "scripts/training_monitor_context.mjs"))} --config ${shellQuote(configFile)}`;
const publishCommand = `node ${shellQuote(path.join(root, "scripts/training_monitor_publish.mjs"))} --config ${shellQuote(configFile)}`;

process.stdout.write(`# Lightweight read-only training monitor turn

${projectPrompt}

## Required workflow

1. Run exactly once with exec:
   ${contextCommand}
2. Judge only from that compact JSON and the project rules above.
3. Pass exactly one JSON object on stdin to:
   ${publishCommand}
4. Final response must be one short line.

Publish JSON schema:

{
  "status": "healthy|stage_progress|progress_stalled|artifact_inconsistent|infrastructure_error|unknown",
  "notify": false,
  "alert_key": "stable-short-key",
  "summary": "concise conclusion, at most 800 characters",
  "evidence": ["at most 12 short facts"]
}

Only abnormal states may set notify=true. Never mutate a workload or project artifact.
`);
