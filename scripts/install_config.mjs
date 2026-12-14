#!/usr/bin/env node

import { loadConfig, repositoryRoot, safeSlug } from "../lib/config.mjs";

const root = repositoryRoot(import.meta.url);
const { configFile, spec } = loadConfig();
const values = [
  root,
  configFile,
  safeSlug(spec?.project?.name),
  spec?.ai?.agent_id || "training-monitor",
  spec?.ai?.model || "",
  spec?.ai?.thinking || "medium",
  String(spec?.ai?.timeout_seconds || 120),
];
process.stdout.write(`${values.join("\0")}\0`);
