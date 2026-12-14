#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig, repositoryRoot, resolveFrom } from "../lib/config.mjs";

const root = repositoryRoot(import.meta.url);
const { configFile, configDir, spec } = loadConfig();
const ai = spec.ai || {};
const mode = String(ai.mode || "rules").toLowerCase();

function runNodeScript(relPath, input = undefined) {
  const run = spawnSync(process.execPath, [path.join(root, relPath), "--config", configFile], {
    cwd: root,
    env: process.env,
    input,
    encoding: "utf8",
    timeout: Number(ai.timeout_seconds || 120) * 1000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (run.status !== 0) {
    throw new Error(`${relPath} failed (exit ${run.status}): ${`${run.stderr || run.stdout || ""}`.trim()}`);
  }
  return run.stdout;
}

function extractJsonObject(text) {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error(`Model response did not contain a valid JSON object: ${trimmed.slice(0, 300)}`);
  }
}

function evaluateWithRules(context) {
  const threshold = Number(ai.consecutive_failures_threshold || 2);
  const unreachable = (context.targets || []).filter(t => t.reachable === false);
  const evidence = [];

  for (const t of context.targets || []) {
    evidence.push(
      `${t.heading}: reachable=${t.reachable}, gpu_busy=${t.gpu_busy}, gpu_idle=${t.gpu_idle}, cmds=${(t.commands || []).length}`,
    );
  }

  if (!context.probe_ok || unreachable.length > 0) {
    const failures = Number(context.consecutive_failures || 1);
    const names = unreachable.map(t => t.heading).join(", ") || "probe";
    if (failures >= threshold) {
      return {
        status: "infrastructure_error",
        notify: true,
        alert_key: `infra-unreachable-${names.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 80)}`,
        summary: `Repeated SSH/probe failure (${failures}x): ${names}`,
        evidence: evidence.slice(0, 12),
      };
    }
    return {
      status: "unknown",
      notify: false,
      alert_key: `transient-probe-failure`,
      summary: `Transient SSH/probe failure (${failures}/${threshold}): ${names}`,
      evidence: evidence.slice(0, 12),
    };
  }

  const material = context.progress?.material;
  const pStatus = typeof material === "object" && material !== null ? String(material.status || "") : "";
  if (pStatus === "progress_stalled" || pStatus === "stalled") {
    return {
      status: "progress_stalled",
      notify: true,
      alert_key: `progress-stalled-${context.project?.name || "run"}`,
      summary: `Progress probe reports stalled training (${JSON.stringify(material).slice(0, 300)})`,
      evidence: [...evidence, `progress_material=${JSON.stringify(material).slice(0, 400)}`].slice(0, 12),
    };
  }
  if (pStatus === "artifact_inconsistent" || pStatus === "inconsistent") {
    return {
      status: "artifact_inconsistent",
      notify: true,
      alert_key: `artifact-inconsistent-${context.project?.name || "run"}`,
      summary: `Progress probe reports inconsistent artifacts (${JSON.stringify(material).slice(0, 300)})`,
      evidence: [...evidence, `progress_material=${JSON.stringify(material).slice(0, 400)}`].slice(0, 12),
    };
  }
  if (pStatus === "complete" || pStatus === "completed") {
    return {
      status: "stage_progress",
      notify: false,
      alert_key: `stage-complete-${context.project?.name || "run"}`,
      summary: `Progress probe reports stage/run completed.`,
      evidence: [...evidence, `progress_material=${JSON.stringify(material).slice(0, 400)}`].slice(0, 12),
    };
  }

  const busyGpus = (context.targets || []).reduce((sum, t) => sum + Number(t.gpu_busy || 0), 0);
  const activeCmds = (context.targets || []).reduce((sum, t) => sum + (t.commands || []).length, 0);
  return {
    status: "healthy",
    notify: false,
    alert_key: "healthy",
    summary: `All ${(context.targets || []).length} target(s) reachable; busy GPUs=${busyGpus}, matching processes/jobs=${activeCmds}.`,
    evidence: evidence.slice(0, 12),
  };
}

function buildLlmMessages(context) {
  const promptFile = resolveFrom(configDir, ai.prompt_file || "monitor_prompt.md");
  const projectPrompt = fs.existsSync(promptFile)
    ? fs.readFileSync(promptFile, "utf8").trim()
    : "Judge whether the training run is healthy or abnormal based on the monitoring JSON.";

  const systemPrompt = [
    "You are a strictly read-only training monitor.",
    "Return ONLY a single JSON object (no surrounding prose) matching this schema:",
    '{',
    '  "status": "healthy|stage_progress|progress_stalled|artifact_inconsistent|infrastructure_error|unknown",',
    '  "notify": false,',
    '  "alert_key": "stable-short-key",',
    '  "summary": "concise conclusion, max 800 chars",',
    '  "evidence": ["up to 12 short facts"]',
    '}',
    "Rules: healthy, stage_progress, and unknown MUST set notify=false. Only progress_stalled, artifact_inconsistent, or infrastructure_error may set notify=true.",
  ].join("\n");

  const userPrompt = `${projectPrompt}\n\n## Current Monitoring Snapshot Context (JSON)\n\n${JSON.stringify(context, null, 2)}`;
  return { systemPrompt, userPrompt };
}

async function callOpenAiCompatible(context) {
  const baseUrl = String(ai.base_url || process.env.LLM_BASE_URL || "").replace(/\/+$/, "");
  const model = String(ai.model || process.env.LLM_MODEL || "");
  if (!baseUrl) throw new Error("ai.base_url (or LLM_BASE_URL) is required for mode=openai_compatible");
  if (!model) throw new Error("ai.model (or LLM_MODEL) is required for mode=openai_compatible");

  const apiKeyEnv = ai.api_key_env || "LLM_API_KEY";
  const apiKey = process.env[apiKeyEnv] || "";
  const { systemPrompt, userPrompt } = buildLlmMessages(context);
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(Number(ai.timeout_seconds || 120) * 1000),
  });
  if (!res.ok) throw new Error(`openai_compatible HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content || "";
  return extractJsonObject(text);
}

async function callAnthropic(context) {
  const baseUrl = String(ai.base_url || "https://api.anthropic.com").replace(/\/+$/, "");
  const model = String(ai.model || process.env.LLM_MODEL || "");
  if (!model) throw new Error("ai.model (or LLM_MODEL) is required for mode=anthropic");
  const apiKeyEnv = ai.api_key_env || "ANTHROPIC_API_KEY";
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`Environment variable ${apiKeyEnv} is not set`);

  const { systemPrompt, userPrompt } = buildLlmMessages(context);
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      temperature: 0,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    }),
    signal: AbortSignal.timeout(Number(ai.timeout_seconds || 120) * 1000),
  });
  if (!res.ok) throw new Error(`anthropic HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const data = await res.json();
  const text = (data?.content || [])
    .filter(part => part.type === "text")
    .map(part => part.text)
    .join("\n");
  return extractJsonObject(text);
}

async function callGemini(context) {
  const baseUrl = String(ai.base_url || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  const model = String(ai.model || process.env.LLM_MODEL || "");
  if (!model) throw new Error("ai.model (or LLM_MODEL) is required for mode=gemini");
  const apiKeyEnv = ai.api_key_env || "GEMINI_API_KEY";
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`Environment variable ${apiKeyEnv} is not set`);

  const { systemPrompt, userPrompt } = buildLlmMessages(context);
  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
      },
    }),
    signal: AbortSignal.timeout(Number(ai.timeout_seconds || 120) * 1000),
  });
  if (!res.ok) throw new Error(`gemini HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const data = await res.json();
  const text = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("\n");
  return extractJsonObject(text);
}

const context = JSON.parse(runNodeScript("scripts/training_monitor_context.mjs"));
let verdict;
if (mode === "rules") {
  verdict = evaluateWithRules(context);
} else if (mode === "openai_compatible") {
  verdict = await callOpenAiCompatible(context);
} else if (mode === "anthropic") {
  verdict = await callAnthropic(context);
} else if (mode === "gemini") {
  verdict = await callGemini(context);
} else if (mode === "openclaw") {
  throw new Error(
    "ai.mode is 'openclaw'. Use scripts/install_openclaw_monitor_jobs.sh to run via OpenClaw cron, or switch ai.mode to 'rules', 'openai_compatible', 'anthropic', or 'gemini' for standalone runs.",
  );
} else {
  throw new Error(`Unsupported ai.mode: ${mode}`);
}

// Enforce non-notify guardrail if an LLM accidentally sets notify=true on benign states
if (["healthy", "stage_progress", "unknown"].includes(verdict.status)) {
  verdict.notify = false;
}

const publishOut = runNodeScript("scripts/training_monitor_publish.mjs", JSON.stringify(verdict));
process.stdout.write(publishOut);
