#!/usr/bin/env node

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { loadConfig, parseTargetsFile, resolveFrom } from "../lib/config.mjs";

const { configDir, spec } = loadConfig();
const targetsFile = resolveFrom(configDir, spec.targets_file || "targets.tsv");
const sshTimeout = Number(spec?.monitoring?.ssh_timeout_seconds || 20);
const extraSshOptions = Array.isArray(spec?.monitoring?.ssh_options)
  ? spec.monitoring.ssh_options.map(String)
  : [];
const processRegex =
  spec?.monitoring?.process_regex ||
  "(train|eval|evaluate|rollout|torchrun|deepspeed|accelerate|vllm|python.*train)";
const storagePaths = Array.isArray(spec?.monitoring?.storage_paths) && spec.monitoring.storage_paths.length > 0
  ? spec.monitoring.storage_paths.map(String)
  : ["/"];
const slurmUser = spec?.monitoring?.slurm_user || process.env.USER || "";
const slurmRecentHours = Number(spec?.monitoring?.slurm_recent_hours || 6);

if (!fs.existsSync(targetsFile)) {
  process.stderr.write(`ERROR targets file is not readable: ${targetsFile}\n`);
  process.exit(2);
}

const targets = parseTargetsFile(targetsFile);

function buildSshArgs(target) {
  const args = [
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${sshTimeout}`,
    "-o", "ConnectionAttempts=1",
    "-o", "ServerAliveInterval=10",
    "-o", "ServerAliveCountMax=2",
    "-o", "StrictHostKeyChecking=accept-new",
    ...extraSshOptions,
  ];
  if (target.port) args.push("-p", target.port);
  if (target.identityFile) args.push("-i", target.identityFile);
  const destination = target.user ? `${target.user}@${target.host}` : target.host;
  args.push(destination);
  return { args, destination };
}

const HOST_PROBE_SCRIPT = [
  'set -uo pipefail',
  'decode_b64() {',
  '  printf \'%s\' "$1" | base64 -d 2>/dev/null || printf \'%s\' "$1" | base64 -D 2>/dev/null || true',
  '}',
  'process_regex=$(decode_b64 "$1")',
  'storage_arg=$(decode_b64 "$2")',
  '',
  'echo "host=$(hostname 2>/dev/null || uname -n) uptime=$(uptime -p 2>/dev/null || uptime 2>/dev/null | sed \'s/^ *//\' || true)"',
  'echo "-- gpu --"',
  'if command -v nvidia-smi >/dev/null 2>&1; then',
  '  nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total \\',
  '    --format=csv,noheader,nounits 2>&1 || true',
  'elif command -v rocm-smi >/dev/null 2>&1; then',
  '  rocm-smi --showuse --showmemuse --csv 2>&1 | tail -n +2 || true',
  'else',
  '  echo "gpu_monitor unavailable"',
  'fi',
  '',
  'echo "-- relevant processes --"',
  '(ps -eo pid=,etimes=,pcpu=,pmem=,args= --sort=-pcpu 2>/dev/null || ps -eo pid=,etime=,pcpu=,pmem=,command= 2>/dev/null) | awk -v pattern="${process_regex}" \'',
  '  BEGIN { found=0; pattern=tolower(pattern) }',
  '  tolower($0) ~ pattern && tolower($0) !~ /(awk|grep|tensorboard|jupyter|job_monitor_snapshot|job_monitor_bridge)/ {',
  '    print',
  '    found++',
  '    if (found >= 24) exit',
  '  }',
  '  END { if (found == 0) print "none" }',
  '\' || true',
  '',
  'echo "-- tmux sessions --"',
  'if command -v tmux >/dev/null 2>&1; then',
  '  sessions=$(tmux list-sessions -F \'#{session_name}|windows=#{session_windows}|attached=#{session_attached}\' 2>/dev/null || true)',
  '  [[ -n "${sessions}" ]] && printf \'%s\\n\' "${sessions}" || echo "none"',
  'elif command -v screen >/dev/null 2>&1; then',
  '  sessions=$(screen -ls 2>/dev/null | grep -E \'^[[:space:]]*[0-9]+\\.\' || true)',
  '  [[ -n "${sessions}" ]] && printf \'%s\\n\' "${sessions}" || echo "none"',
  'else',
  '  echo "tmux unavailable"',
  'fi',
  '',
  'echo "-- storage --"',
  'if [[ -n "${storage_arg}" ]]; then',
  '  IFS=$\'\\x1f\' read -r -a storage <<<"${storage_arg}"',
  '  if (( ${#storage[@]} > 0 )); then',
  '    df -h -- "${storage[@]}" 2>/dev/null | awk \'NR == 1 || !seen[$1]++\' || df -h "${storage[@]}" 2>/dev/null | awk \'NR == 1 || !seen[$1]++\' || true',
  '  fi',
  'fi',
].join("\n") + "\n";

const SLURM_PROBE_SCRIPT = [
  'set -uo pipefail',
  'slurm_user=$1',
  'recent_hours=$2',
  '',
  'echo "-- queued and running --"',
  'if command -v squeue >/dev/null 2>&1; then',
  '  queue=$(squeue -h -u "${slurm_user}" -o \'%A|%j|%T|elapsed=%M|left=%L|nodes=%D|reason=%R\' 2>/dev/null || true)',
  '  [[ -n "${queue}" ]] && printf \'%s\\n\' "${queue}" || echo "none"',
  'else',
  '  echo "squeue unavailable"',
  'fi',
  '',
  'echo "-- terminal in recent window --"',
  'if command -v sacct >/dev/null 2>&1; then',
  '  recent=$(sacct -u "${slurm_user}" -S "now-${recent_hours}hours" -X -n -P \\',
  '    -o JobID,JobName,State,Elapsed,ExitCode 2>/dev/null | sed \'/^[[:space:]]*$/d\' | tail -n 24 || true)',
  '  [[ -n "${recent}" ]] && printf \'%s\\n\' "${recent}" || echo "none"',
  'else',
  '  echo "sacct unavailable"',
  'fi',
].join("\n") + "\n";

function probeHost(target, isLocal) {
  const regexB64 = Buffer.from(processRegex, "utf8").toString("base64");
  const storageB64 = Buffer.from(storagePaths.join("\u001f"), "utf8").toString("base64");
  const timeoutMs = (sshTimeout + 15) * 1000;

  let run;
  let heading;
  if (isLocal) {
    heading = `===== LOCAL ${target.name} =====`;
    run = spawnSync("bash", ["-s", "--", regexB64, storageB64], {
      input: HOST_PROBE_SCRIPT,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C" },
    });
  } else {
    const { args, destination } = buildSshArgs(target);
    const portSuffix = target.port ? `:${target.port}` : "";
    heading = `===== SSH ${target.name} ${destination}${portSuffix} =====`;
    run = spawnSync(
      "ssh",
      [...args, "LC_ALL=C bash -s --", regexB64, storageB64],
      {
        input: HOST_PROBE_SCRIPT,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
  }

  process.stdout.write(`${heading}\n`);
  const combined = `${run.stdout || ""}${run.stderr || ""}`.trim();
  if (run.status === 0 && !run.error) {
    if (combined) process.stdout.write(`${combined}\n`);
    return true;
  }
  const code = run.error?.code || (run.status ?? 1);
  process.stdout.write(`UNREACHABLE ssh_exit=${code}\n`);
  if (combined) {
    const tail = combined.split(/\r?\n/).slice(-4).join("\n");
    process.stdout.write(`${tail}\n`);
  }
  return false;
}

function probeSlurm(target) {
  const { args, destination } = buildSshArgs(target);
  const timeoutMs = (sshTimeout + 15) * 1000;
  process.stdout.write(`===== SLURM ${target.name} ${destination} =====\n`);

  const run = spawnSync(
    "ssh",
    [...args, "LC_ALL=C LANG=C bash -s --", slurmUser, String(slurmRecentHours)],
    {
      input: SLURM_PROBE_SCRIPT,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  const combined = `${run.stdout || ""}${run.stderr || ""}`.trim();
  if (run.status === 0 && !run.error) {
    if (combined) process.stdout.write(`${combined}\n`);
    return true;
  }
  const code = run.error?.code || (run.status ?? 1);
  process.stdout.write(`UNREACHABLE ssh_exit=${code}\n`);
  if (combined) {
    const tail = combined.split(/\r?\n/).slice(-4).join("\n");
    process.stdout.write(`${tail}\n`);
  }
  return false;
}

process.stdout.write(`snapshot_at=${new Date().toISOString()}\n`);
let allOk = true;
for (const target of targets) {
  if (target.kind === "ssh" || target.kind === "gpu" || target.kind === "notebook") {
    if (!probeHost(target, false)) allOk = false;
  } else if (target.kind === "local") {
    if (!probeHost(target, true)) allOk = false;
  } else if (target.kind === "slurm") {
    if (!probeSlurm(target)) allOk = false;
  } else {
    process.stdout.write(`===== INVALID TARGET ${target.name} kind=${target.kind} =====\n`);
    allOk = false;
  }
}

process.exit(allOk ? 0 : 1);
