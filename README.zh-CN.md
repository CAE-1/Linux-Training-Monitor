# Linux Training Monitor（Linux 通用只读训练任务定时监控器）

[English README](./README.md)

一个面向 **Linux 环境** 的 **只读、低 Token 消耗、平台无关、模型无关** 的 GPU / 机器学习训练任务定时监控工具。

---

## 为什么做这个项目？

目前 **Windows 和 macOS 端的 Codex 已经原生支持定时任务（Automations）**，但 **Linux 端并不支持定时任务**——而绝大多数深度学习工作站、无头 GPU 服务器和 Slurm 训练集群都跑在 Linux 上。

**Linux Training Monitor** 正是为了补齐 **Linux 端无人值守定时巡检训练任务** 这块空白（同时也兼容在 macOS 上通过 SSH 监控远端 Linux 服务器）：

* **不绑定任何特定算力/云平台**：只要目标机器支持标准 **SSH 连接**（实验室工作站、云服务器、容器实例、`~/.ssh/config` 跳板机、Slurm 集群，甚至直接监控 Linux 本机 `local`），开箱即用。
* **不绑定 ChatGPT / OpenAI**：支持 **纯规则零 LLM 模式**、**任意 OpenAI 兼容接口**（Ollama / vLLM / DeepSeek / OpenRouter / 通义千问 / Gemini 兼容接口 / OpenAI）、**原生 Claude / Gemini API**，也完整兼容 **OpenClaw** 定时 Agent（可用 OpenClaw 配置的任意模型）。
* **原生对接 Linux 定时调度**：直接配合 Linux `crontab`、`systemd timer` 或 `openclaw cron` 长期稳定运行。
* **零外部依赖**：纯 Node.js 20+ 与 OpenSSH，无需 `npm install`。

---

## 工作原理

```text
Linux GPU 服务器 / 任意 SSH 主机 / Slurm 集群 / Linux 本机
  （nvidia-smi / rocm-smi、训练进程、tmux/screen、磁盘、Slurm 队列、可选 TensorBoard/Checkpoint 探针）
            │
            │  1. 零推理只读 SSH 采集（scripts/job_monitor_snapshot.mjs）
            ▼
  状态归一化与哈希去重（scripts/job_monitor_bridge.mjs）
  - 自动过滤时间、PID、uptime 和正常 GPU 波动，避免产生垃圾事件
  - 实质状态变化写入 latest.json 与 events.jsonl
            │
            │  2. 压缩低 Token 上下文（scripts/training_monitor_context.mjs）
            ▼
  异常研判引擎（按需任选其一）：
  - rules              -> 确定性规则判断，零 API 费用（scripts/run_ai_check.mjs）
  - openai_compatible  -> Ollama / vLLM / DeepSeek / OpenRouter / Qwen / OpenAI 等
  - anthropic / gemini -> 原生 Claude 或 Gemini REST API
  - openclaw           -> OpenClaw 隔离定时 Agent（scripts/install_openclaw_monitor_jobs.sh）
            │
            │  3. 严格 Schema 校验与 alert_key 去重（scripts/training_monitor_publish.mjs）
            ▼
  可插拔异常通知（仅真实异常才推送，正常进展静默记录）：
  - 桌面通知（scripts/notify_desktop.sh：Linux notify-send，亦兼容 macOS 通知中心）
  - 通用 Webhook（scripts/notify_webhook.mjs：飞书、钉钉、企业微信、Slack、Discord、Telegram、自定义 JSON）
  - 任意从 stdin 读取单行消息的自定义通知脚本
```

> **严格只读原则**：监控器仅读取状态与产物，永远不具备启动、停止、取消、重提任务、修改代码/Checkpoint 或关机权限。

---

## 环境要求

* **Linux**（核心面向环境；亦可在 macOS 上直接运行）
* **Node.js 20+**（零外部依赖，无需 `npm install`）
* **OpenSSH**（`ssh`），提前配置好无交互密钥登录（`BatchMode=yes`，支持 `~/.ssh/config` 别名与跳板机）
* *（可选）* 如需托管到 OpenClaw 定时任务，再安装 OpenClaw CLI

---

## 快速开始

### 1. 克隆并复制本地配置模板

```bash
git clone https://github.com/CAE-1/Linux-Training-Monitor.git
cd Linux-Training-Monitor

cp config/targets.example.tsv config/targets.tsv
cp config/monitor_spec.example.json config/monitor_spec.json
cp config/monitor_prompt.example.md config/monitor_prompt.md
```

*（`config/targets.tsv`、`config/monitor_spec.json`、`config/monitor_prompt.md` 已写入 `.gitignore`，不会误提交到 Git。）*

### 2. 配置 SSH 目标（`config/targets.tsv`）

只需提供标准 SSH 连接信息即可，无需绑定任何特定算力平台：

```tsv
# name	kind	host	port	user	identity_file
gpu-server-1	ssh	gpu.example.com	22	ubuntu	-
lab-box	ssh	my-ssh-config-alias	-	-	-
cloud-node	ssh	203.0.113.10	22022	root	~/.ssh/id_ed25519
hpc-cluster	slurm	slurm-login-alias	-	-	-
# local-gpu	local	-	-	-	-
```

* `kind` 支持：`ssh`（任意 SSH Linux 服务器）、`slurm`（通过 SSH 连接的 Slurm 登录节点）、`local`（直接监控当前 Linux 本机）。
* 可选列填 `-` 表示省略（例如已在 `~/.ssh/config` 里配好 `Host`、`Port`、`User`、`IdentityFile` 或 `ProxyJump`）。
* **不要在文件中存放密码**。

### 3. 手动执行只读验证

```bash
# 分步验证
node scripts/job_monitor_snapshot.mjs --config config/monitor_spec.json
node scripts/job_monitor_bridge.mjs --config config/monitor_spec.json
node scripts/training_monitor_context.mjs --config config/monitor_spec.json

# 或一键跑完「采集 -> 研判 -> 去重落盘/通知」
node scripts/run_once.mjs --config config/monitor_spec.json
```

---

## 研判模式配置（不限于 ChatGPT）

在 `config/monitor_spec.json` 的 `ai.mode` 中任选一种：

1. **纯规则模式（`rules`，默认推荐起步）**：无需任何大模型或 API Key，自动检测连续 SSH 失联、进度探针卡死（`progress_stalled`）与产物不一致（`artifact_inconsistent`）。
2. **任意 OpenAI 兼容模型（`openai_compatible`）**：填写 `base_url`、`model`、`api_key_env`，即可接入 **本地 Ollama、vLLM、DeepSeek、OpenRouter、通义千问、Gemini 兼容接口或 OpenAI**（本地 Ollama 可不设 API Key）。
3. **原生 Claude / Gemini（`anthropic` / `gemini`）**：分别通过 `ANTHROPIC_API_KEY` 或 `GEMINI_API_KEY` 直连官方接口。
4. **OpenClaw 定时 Agent（`openclaw`）**：
   ```bash
   bash scripts/install_openclaw_monitor_jobs.sh --config config/monitor_spec.json
   openclaw cron list --all --json
   # 确认配置无误后再启用（默认创建为 disabled）
   openclaw cron enable <snapshot-job-id>
   openclaw cron enable <ai-job-id>
   ```
   `ai.model` 留空则自动使用你在 OpenClaw 中配置的默认模型，也可指定 OpenClaw 支持的任意 `<provider>/<model>`。

---

## 在 Linux 上定时运行（`crontab` / `systemd`）

不依赖 Windows/macOS 桌面端，直接用 Linux 自带 `crontab -e` 每 30 分钟自动巡检一次：

```cron
*/30 * * * * /usr/bin/env node /path/to/Linux-Training-Monitor/scripts/run_once.mjs --config /path/to/Linux-Training-Monitor/config/monitor_spec.json >> /tmp/linux-training-monitor.log 2>&1
```

---

## 可选项目进度探针（Progress Probe）

开启 `progress_probe.enabled: true` 即可结合训练日志、TensorBoard 步数、Checkpoint 和完成标记做深度防卡死监控：

* [`examples/basic_progress_probe.sh`](./examples/basic_progress_probe.sh)：最小本地 step / checkpoint / marker 探针示例。
* [`examples/ssh_tensorboard_probe.sh`](./examples/ssh_tensorboard_probe.sh)：通用 SSH 远程探针，自动通过 `targets.tsv` 检查远端目录的 TensorBoard 事件文件 / `.log` 更新时间、Checkpoint 数量与完成标记。

---

## 通知方式

默认关闭通知（`notification.enabled: false`），开启后可自由选择通知脚本：

* **桌面通知（`scripts/notify_desktop.sh`）**：支持 Linux（`notify-send`）及 macOS（系统通知中心）。
* **通用 Webhook（`scripts/notify_webhook.mjs`）**：通过环境变量 `WEBHOOK_URL` 自动识别并发送至 **飞书 / Lark、钉钉、企业微信、Slack、Discord、Telegram** 或自定义 JSON 接口。

---

## 安全与隐私提示

* 切勿将真实的 `targets.tsv`、`monitor_spec.json`、SSH 私钥、API Key 或 Webhook URL 提交到公开仓库。
* 建议为监控配置只读或最小权限 SSH 密钥，且自定义进度探针保持严格只读。

---

## 开源协议

[MIT](./LICENSE)
