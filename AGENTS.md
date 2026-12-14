# Repository rules

- Keep the monitor strictly read-only. It may inspect SSH hosts, GPUs, processes,
  tmux/screen sessions, disk usage, Slurm queues, logs, TensorBoard metadata, and
  artifacts, but it must never start, stop, cancel, resubmit, or mutate workloads.
- Never commit API keys, webhook URLs, passwords, SSH private keys, agent identity
  files, or runtime state.
- Keep server/project-specific paths and artifact contracts in local configuration
  or custom probe scripts, not in the generic core.
- New scheduled jobs must be created disabled by default until manually verified.
