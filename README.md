# Linux Training Monitor

[中文文档](./README.zh-CN.md)

A **read-only, low-token, vendor-neutral** scheduled monitor for long-running ML/GPU training jobs on **Linux** over **standard SSH** (plus optional Slurm and local Linux hosts).

---

## Why This Exists

While **Codex on Windows and macOS** natively supports scheduled / recurring tasks, **Linux currently lacks built-in scheduled task monitoring in Codex** — even though most real-world GPU workstations, remote devboxes, and HPC/Slurm training workflows run on Linux.

**Linux Training Monitor** fills that gap with a lightweight, strictly read-only scheduled monitoring pipeline tailored for Linux environments (and also portable to macOS if you monitor remote Linux servers from a Mac):

- **No platform or cloud lock-in**: Works with any Linux GPU/CPU machine reachable via **standard SSH** (bare-metal workstations, lab servers, cloud VMs, containers, `~/.ssh/config` jump hosts, Slurm clusters, or `local`).
- **No ChatGPT / OpenAI lock-in**: Run with **zero-LLM deterministic rules** (`mode: "rules"`), **any OpenAI-compatible API** (Ollama, vLLM, DeepSeek, OpenRouter, Qwen, Gemini-compat, OpenAI), **native Anthropic Claude / Google Gemini APIs**, or **OpenClaw** scheduled agents using any model you prefer.
- **Native Linux scheduling**: Plug directly into standard Linux `crontab`, `systemd` timers, or `openclaw cron`.
- **Zero `npm install`**: Built purely on Node.js 20+ built-in APIs and OpenSSH.

---

## Architecture

```text
Linux GPU Hosts / SSH Servers / Slurm Clusters / Local Machine
  (nvidia-smi / rocm-smi, ps, tmux/screen, df, squeue/sacct, optional TensorBoard/checkpoint probe)
            │
            │  1. Zero-inference read-only SSH collection (`job_monitor_snapshot.mjs`)
            ▼
  Normalized Snapshot & Material-State Hashing (`job_monitor_bridge.mjs`)
  - Filters out noisy timestamps, PIDs, uptime & minor GPU utilization jitter
  - Records real state transitions in `events.jsonl` and `latest.json`
            │
            │  2. Compact low-token JSON context (`training_monitor_context.mjs`)
            ▼
  Analyzer (choose one):
  - `rules`                -> Deterministic, zero-API-cost checks (`run_ai_check.mjs`)
  - `openai_compatible`    -> Ollama, vLLM, DeepSeek, OpenRouter, Gemini-compat, OpenAI...
  - `anthropic` / `gemini` -> Native Claude or Gemini API
  - `openclaw`             -> Isolated OpenClaw cron agent (`install_openclaw_monitor_jobs.sh`)
            │
            │  3. Strict verdict validation & `alert_key` deduplication (`training_monitor_publish.mjs`)
            ▼
  Pluggable Notifications (only on real anomalies):
  - Desktop (`notify_desktop.sh`: Linux `notify-send`, plus macOS `osascript`)
  - Universal Webhooks (`notify_webhook.mjs`: Slack, Discord, Feishu/Lark, DingTalk, WeCom, Telegram, Generic JSON)
  - Any custom script accepting a single-line message on `stdin`
```

> **Strictly Read-Only**: The monitor only inspects hosts and artifacts. It never starts, stops, cancels, resubmits, or modifies workloads, code, checkpoints, or power states.

---

## Prerequisites

- **Linux** (primary target; also works on macOS)
- **Node.js 20+** (zero `npm install` needed — uses only Node.js built-ins + native `fetch`)
- **OpenSSH** (`ssh`) with non-interactive key-based authentication (`BatchMode=yes`, e.g. SSH keys or `~/.ssh/config`)
- *(Optional)* **OpenClaw CLI** if you prefer OpenClaw-managed cron jobs instead of Linux `crontab` / `systemd`

---

## Quick Start

### 1. Clone & Create Local Configs

```bash
git clone https://github.com/CAE-1/Linux-Training-Monitor.git
cd Linux-Training-Monitor

cp config/targets.example.tsv config/targets.tsv
cp config/monitor_spec.example.json config/monitor_spec.json
cp config/monitor_prompt.example.md config/monitor_prompt.md
```

*(Local `config/targets.tsv`, `config/monitor_spec.json`, and `config/monitor_prompt.md` are `.gitignore`d so your hostnames and paths stay out of Git.)*

### 2. Configure Your SSH Targets (`config/targets.tsv`)

Any host you can reach via `ssh` works — no cloud/platform SDK required:

```tsv
# name	kind	host	port	user	identity_file
gpu-server-1	ssh	gpu.example.com	22	ubuntu	-
lab-box	ssh	my-ssh-config-alias	-	-	-
cloud-node	ssh	203.0.113.10	22022	root	~/.ssh/id_ed25519
hpc-cluster	slurm	slurm-login-alias	-	-	-
# local-gpu	local	-	-	-	-
```

- `kind`: `ssh` (any remote Linux machine), `slurm` (Slurm login node over SSH), or `local` (inspect this Linux host directly without SSH).
- Use `-` to omit optional columns when `host` is an alias in `~/.ssh/config` (including `ProxyJump` / bastion hosts).
- Never put passwords in `targets.tsv`.

### 3. Dry-Run Read-Only Collection

```bash
node scripts/job_monitor_snapshot.mjs --config config/monitor_spec.json
node scripts/job_monitor_bridge.mjs --config config/monitor_spec.json
node scripts/training_monitor_context.mjs --config config/monitor_spec.json
```

Or run the entire pipeline once (snapshot + bridge + analyzer + deduplicated publish):

```bash
node scripts/run_once.mjs --config config/monitor_spec.json
```

---

## Choosing an Analyzer Mode (`config/monitor_spec.json`)

Set `ai.mode` to whichever engine fits your stack — **no ChatGPT/OpenAI account required**:

### Option A: Zero-LLM Rule Mode (`"mode": "rules"`)

No API key or model needed. Automatically alerts on repeated SSH failures (`consecutive_failures_threshold`), stalled progress probes, or inconsistent artifacts:

```json
"ai": {
  "enabled": true,
  "mode": "rules",
  "consecutive_failures_threshold": 2
}
```

### Option B: Any OpenAI-Compatible Endpoint (`"mode": "openai_compatible"`)

Works with **Ollama**, **vLLM**, **DeepSeek**, **OpenRouter**, **Qwen/DashScope**, **Google Gemini OpenAI-compat**, or **OpenAI**:

```json
"ai": {
  "enabled": true,
  "mode": "openai_compatible",
  "prompt_file": "monitor_prompt.md",
  "base_url": "http://127.0.0.1:11434/v1",
  "api_key_env": "LLM_API_KEY",
  "model": "qwen2.5:7b",
  "timeout_seconds": 120
}
```

*(For local Ollama/vLLM without authentication, `LLM_API_KEY` can be left unset.)*

### Option C: Native Anthropic Claude or Google Gemini (`"mode": "anthropic"` / `"gemini"`)

```json
"ai": {
  "enabled": true,
  "mode": "anthropic",
  "prompt_file": "monitor_prompt.md",
  "api_key_env": "ANTHROPIC_API_KEY",
  "model": "claude-haiku-4-5",
  "timeout_seconds": 120
}
```

Or for Google Gemini:

```json
"ai": {
  "enabled": true,
  "mode": "gemini",
  "prompt_file": "monitor_prompt.md",
  "api_key_env": "GEMINI_API_KEY",
  "model": "gemini-2.5-flash",
  "timeout_seconds": 120
}
```

### Option D: OpenClaw Scheduled Agent (`"mode": "openclaw"`)

If you use [OpenClaw](https://github.com/openclaw/openclaw) on Linux, declare the isolated read-only agent and cron jobs (created **disabled** by default). Leave `ai.model` empty to use your OpenClaw default model, or set any `<provider>/<model>` supported by OpenClaw:

```bash
bash scripts/install_openclaw_monitor_jobs.sh --config config/monitor_spec.json
openclaw cron list --all --json

# Enable after verifying the snapshot and prompt:
openclaw cron enable <snapshot-job-id>
openclaw cron enable <ai-job-id>
```

---

## Scheduling on Linux (`crontab` / `systemd`)

Run `scripts/run_once.mjs` on any schedule without needing OpenClaw or a desktop app — for example, every 30 minutes via `crontab -e`:

```cron
*/30 * * * * /usr/bin/env node /path/to/Linux-Training-Monitor/scripts/run_once.mjs --config /path/to/Linux-Training-Monitor/config/monitor_spec.json >> /tmp/linux-training-monitor.log 2>&1
```

---

## Optional Progress Probes

Add project-specific progress checks (TensorBoard steps, checkpoint files, log freshness, completion markers) via `progress_probe.command`. Any script that writes a JSON object to `stdout` works:

- [`examples/basic_progress_probe.sh`](./examples/basic_progress_probe.sh): Minimal local step/checkpoint/marker probe.
- [`examples/ssh_tensorboard_probe.sh`](./examples/ssh_tensorboard_probe.sh): Generic SSH probe that inspects remote TensorBoard `events.out.tfevents*` / `*.log` freshness, checkpoints, and completion markers over any target in `targets.tsv`.

Put stable state in `material` (used for change hashing) and changing numbers/timestamps in `details` (passed to the analyzer without triggering noisy diff events).

---

## Notifications

Notifications are disabled by default (`notification.enabled: false`). Point `notification.script` to any executable that reads the alert message from `stdin`:

| Script | Description |
| :--- | :--- |
| `scripts/notify_desktop.sh` | Desktop notification on **Linux** (`notify-send`) and **macOS** (`osascript`). |
| `scripts/notify_webhook.mjs` | Zero-dependency webhook sender supporting **Slack**, **Discord**, **Feishu/Lark**, **DingTalk**, **WeCom**, **Telegram**, and generic JSON endpoints. |

Example webhook setup (keep `WEBHOOK_URL` in your shell environment rather than committing it to JSON):

```bash
export WEBHOOK_URL="https://open.feishu.cn/open-apis/bot/v2/hook/..."
# WEBHOOK_FORMAT defaults to "auto" (auto-detects Feishu, DingTalk, WeCom, Slack, Discord, or falls back to generic JSON)
```

Normal (`healthy`), milestone (`stage_progress`), and transient (`unknown`) statuses never trigger alerts; repeated alerts with the same `alert_key` are automatically deduplicated.

---

## Runtime State Files

Saved under `monitoring.state_dir` (default `~/.local/state/linux-training-monitor`, mode `0700`, never committed to Git):

- `latest.json` / `latest.txt`: Latest structured snapshot and raw probe text.
- `events.jsonl`: History of material state changes.
- `pending_event.json`: Most recent material change event.
- `ai_monitor_latest.json`: Latest analyzer verdict and notification delivery result.
- `ai_monitor_history.jsonl`: Full verdict history.

---

## Security & Privacy Best Practices

- Never commit `config/targets.tsv`, `config/monitor_spec.json`, SSH private keys, API keys, or webhook URLs.
- Use read-only SSH accounts or least-privilege keys whenever possible.
- Keep all custom progress probes strictly read-only.

---

## License

[MIT](./LICENSE)
