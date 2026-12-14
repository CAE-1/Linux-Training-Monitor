#!/usr/bin/env node

/**
 * Universal zero-dependency webhook notifier for training alerts.
 *
 * Reads the alert message from stdin (and optional MONITOR_VERDICT_JSON env).
 *
 * Supported env vars:
 *   WEBHOOK_URL          - Destination URL (Slack, Discord, Feishu/Lark, DingTalk, WeCom, or custom HTTP endpoint)
 *   WEBHOOK_FORMAT       - auto (default) | generic | slack | discord | feishu | dingtalk | wecom | telegram
 *   TELEGRAM_BOT_TOKEN   - Used when WEBHOOK_FORMAT=telegram
 *   TELEGRAM_CHAT_ID     - Used when WEBHOOK_FORMAT=telegram
 */

let message = "";
for await (const chunk of process.stdin) message += chunk;
message = message.replace(/\r?\n/g, " ").trim().slice(0, 2000);
if (!message) {
  process.stderr.write("Empty alert message\n");
  process.exit(2);
}

let verdict = null;
try {
  if (process.env.MONITOR_VERDICT_JSON) verdict = JSON.parse(process.env.MONITOR_VERDICT_JSON);
} catch {}

let format = String(process.env.WEBHOOK_FORMAT || "auto").toLowerCase();
const url = process.env.WEBHOOK_URL || "";

if (format === "telegram") {
  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  const chatId = process.env.TELEGRAM_CHAT_ID || "";
  if (!token || !chatId) {
    process.stderr.write("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required for WEBHOOK_FORMAT=telegram\n");
    process.exit(2);
  }
  const tgUrl = `https://api.telegram.org/bot${token}/sendMessage`;
  const res = await fetch(tgUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: message }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    process.stderr.write(`Telegram HTTP ${res.status}: ${(await res.text()).slice(0, 300)}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, channel: "telegram" })}\n`);
  process.exit(0);
}

if (!url) {
  process.stderr.write("WEBHOOK_URL is not set\n");
  process.exit(2);
}

if (format === "auto") {
  if (url.includes("open.feishu.cn") || url.includes("open.larksuite.com")) format = "feishu";
  else if (url.includes("oapi.dingtalk.com")) format = "dingtalk";
  else if (url.includes("qyapi.weixin.qq.com")) format = "wecom";
  else if (url.includes("hooks.slack.com")) format = "slack";
  else if (url.includes("discord.com/api/webhooks") || url.includes("discordapp.com/api/webhooks")) format = "discord";
  else format = "generic";
}

let payload;
if (format === "feishu") {
  payload = { msg_type: "text", content: { text: message } };
} else if (format === "dingtalk" || format === "wecom") {
  payload = { msgtype: "text", text: { content: message } };
} else if (format === "slack") {
  payload = { text: message };
} else if (format === "discord") {
  payload = { content: message };
} else {
  payload = {
    source: "linux-training-monitor",
    project: process.env.MONITOR_PROJECT_NAME || null,
    message,
    verdict,
    sent_at: new Date().toISOString(),
  };
}

const res = await fetch(url, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(15_000),
});
if (!res.ok) {
  process.stderr.write(`Webhook (${format}) HTTP ${res.status}: ${(await res.text()).slice(0, 300)}\n`);
  process.exit(1);
}
process.stdout.write(`${JSON.stringify({ ok: true, channel: `webhook:${format}` })}\n`);
