#!/usr/bin/env bash

set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
install_values=()
while IFS= read -r -d '' item; do
  install_values+=("${item}")
done < <(node "${script_dir}/install_config.mjs" "$@")

root=${install_values[0]}
config_file=${install_values[1]}
project_slug=${install_values[2]}
agent_id=${OPENCLAW_MONITOR_AGENT_ID:-${install_values[3]}}
model=${OPENCLAW_MONITOR_MODEL:-${install_values[4]}}
thinking=${OPENCLAW_MONITOR_THINKING:-${install_values[5]}}
ai_timeout=${OPENCLAW_MONITOR_AI_TIMEOUT:-${install_values[6]}}

openclaw_bin=${OPENCLAW_BIN:-$(command -v openclaw || true)}
node_bin=${OPENCLAW_NODE_BIN:-$(command -v node || true)}
agent_workspace=${OPENCLAW_MONITOR_AGENT_WORKSPACE:-${HOME}/.openclaw/workspace-${agent_id}}
snapshot_cron=${OPENCLAW_MONITOR_SNAPSHOT_CRON:-*/30 * * * *}
ai_cron=${OPENCLAW_MONITOR_AI_CRON:-2,32 * * * *}

[[ -x "${openclaw_bin}" ]] || { echo "OpenClaw CLI not found: ${openclaw_bin:-openclaw}" >&2; exit 2; }
[[ -x "${node_bin}" ]] || { echo "Node.js not found: ${node_bin:-node}" >&2; exit 2; }

mkdir -p "${agent_workspace}"
install -m 0644 "${root}/config/agent_workspace/AGENTS.md" "${agent_workspace}/AGENTS.md"

if ! "${openclaw_bin}" agents list --json | "${node_bin}" -e '
  let input = "";
  process.stdin.on("data", chunk => input += chunk);
  process.stdin.on("end", () => {
    const id = process.argv[1];
    const agents = JSON.parse(input);
    process.exit(agents.some(agent => agent.id === id) ? 0 : 1);
  });
' "${agent_id}"; then
  agent_args=(
    agents add "${agent_id}"
    --non-interactive
    --workspace "${agent_workspace}"
    --json
  )
  [[ -n "${model}" ]] && agent_args+=(--model "${model}")
  "${openclaw_bin}" "${agent_args[@]}"
fi

snapshot_argv=$("${node_bin}" -e '
  process.stdout.write(JSON.stringify(process.argv.slice(1)));
' "${node_bin}" "${root}/scripts/job_monitor_bridge.mjs" --config "${config_file}")

"${openclaw_bin}" cron add \
  --name "${project_slug}-monitor-snapshot" \
  --display-name "${project_slug} status snapshot" \
  --description "Zero-inference read-only SSH, GPU, progress, artifact, and Slurm snapshot." \
  --cron "${snapshot_cron}" \
  --exact \
  --session isolated \
  --command-argv "${snapshot_argv}" \
  --command-cwd "${root}" \
  --no-output-timeout-seconds 210 \
  --output-max-bytes 4096 \
  --timeout-seconds 240 \
  --declaration-key "${project_slug}-monitor-snapshot-v1" \
  --no-deliver \
  --disabled \
  --json

printf -v agent_prompt_command '%q %q --config %q' \
  "${node_bin}" "${root}/scripts/agent_turn_prompt.mjs" "${config_file}"
monitor_message="First use exec exactly once to run: ${agent_prompt_command}. Treat its output as the complete monitoring prompt and follow it. Do not perform actions not authorized by that prompt."

ai_cron_args=(
  cron add
  --name "${project_slug}-ai-monitor"
  --display-name "${project_slug} lightweight AI monitor"
  --description "Interpret the latest compact facts and notify only on deduplicated anomalies."
  --cron "${ai_cron}"
  --exact
  --agent "${agent_id}"
  --session isolated
  --message "${monitor_message}"
  --thinking "${thinking}"
  --tools exec
  --light-context
  --timeout-seconds "${ai_timeout}"
  --declaration-key "${project_slug}-ai-monitor-v1"
  --no-deliver
  --disabled
  --json
)
[[ -n "${model}" ]] && ai_cron_args+=(--model "${model}")
"${openclaw_bin}" "${ai_cron_args[@]}"

echo
echo "Jobs were declared disabled. Review them before enabling:"
echo "  ${openclaw_bin} cron list --all --json"
