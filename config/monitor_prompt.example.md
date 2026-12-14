# Training monitor analysis prompt

Use the compact JSON context to judge the current training/evaluation state.

Project-specific rules to customize:

- State which SSH target(s) and workload(s) should be active in the current phase.
- State how long a log/TensorBoard/global-step gap counts as a stall.
- State which checkpoint, completion marker, or evaluation artifact should exist at each stage.
- State which future-stage artifacts are allowed to be absent.

Status rules:

- Use `healthy` for normal expected progress (`notify: false`).
- Use `stage_progress` when a major expected artifact or phase finishes (`notify: false`).
- Use `progress_stalled` only when an expected active workload has stalled past the configured window (`notify: true`).
- Use `artifact_inconsistent` only when artifacts contradict their expected ordering or completion contract (`notify: true`).
- A single transient SSH or collection failure is `unknown` (`notify: false`). Repeated failure may become `infrastructure_error` (`notify: true`).
- Keep the same `alert_key` for the same ongoing issue so alerts are deduplicated.
- When evidence is insufficient, return `unknown` and do not guess.

Keep the summary concise and remain strictly read-only.
