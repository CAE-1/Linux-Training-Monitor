import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function repositoryRoot(importMetaUrl) {
  return path.resolve(path.dirname(fileURLToPath(importMetaUrl)), "..");
}

export function expandHome(value) {
  if (typeof value !== "string") return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

export function resolveFrom(baseDir, value) {
  const expanded = expandHome(value);
  if (typeof expanded !== "string" || expanded.length === 0) return expanded;
  return path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
}

export function configArgument(argv = process.argv.slice(2), fallback = "config/monitor_spec.json") {
  const index = argv.indexOf("--config");
  if (index >= 0) {
    if (!argv[index + 1]) throw new Error("--config requires a path");
    return path.resolve(expandHome(argv[index + 1]));
  }
  return path.resolve(
    expandHome(process.env.TRAINING_MONITOR_CONFIG || process.env.OPENCLAW_MONITOR_CONFIG || fallback),
  );
}

export function loadConfig(argv = process.argv.slice(2), fallback = "config/monitor_spec.json") {
  const configFile = configArgument(argv, fallback);
  const configDir = path.dirname(configFile);
  const spec = JSON.parse(fs.readFileSync(configFile, "utf8"));
  if (spec.schema_version !== 1) throw new Error("unsupported schema_version");
  return { configFile, configDir, spec };
}

export function stateDirectory(configDir, spec) {
  const configured = spec?.monitoring?.state_dir || "~/.local/state/linux-training-monitor";
  return resolveFrom(configDir, configured);
}

export function parseTargetsFile(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  const targets = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = rawLine.replace(/\r$/, "").split("\t");
    const [name = "", kind = "ssh", host = "-", port = "-", user = "-", identityFile = "-"] = parts.map(v => v.trim());
    if (!name) continue;
    targets.push({
      name,
      kind: kind.toLowerCase(),
      host: host === "-" ? "" : host,
      port: port === "-" ? "" : port,
      user: user === "-" ? "" : user,
      identityFile: identityFile && identityFile !== "-" ? expandHome(identityFile) : "",
    });
  }
  return targets;
}

export function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function safeSlug(value) {
  const slug = String(value || "training-monitor")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "training-monitor";
}
