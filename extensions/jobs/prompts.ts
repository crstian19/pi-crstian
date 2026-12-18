// Adapted from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, 2025-2026 Can Bölük, 2026 Stencil Labs, Inc.
//
// Prompt wording and small formatting helpers copied from omp's prompts/tools/*.md,
// tools/details/bash.ts, session/async-job-delivery.ts and session/harness-tags.ts.
// The templates keep omp's wording; pi has only bash jobs (no services, subagents or
// reply waits), so the rendered strings drop those clauses.

/** omp prompts/tools/wait.md, verbatim. */
export const WAIT_PROMPT_TEMPLATE = `Wait only when blocked with nothing else to do.
Blocks on background jobs/services you started, or on the answer to a question you sent this run{% if subagent %}, or on your parent's next message{% endif %}.
Nothing you started running and no answer owed? Returns at once; so does a wait on an agent that is idle with nothing to wake it, or that is waiting on you.
- MUST wait only on your own jobs/services, or rarely the answer to a question that blocks you.
- NEVER wait for another agent's progress or for messages nobody owes you.
- Agent you wait on is waiting on you? Answer it first.
- Result in, other jobs still running? SHOULD act on it before waiting again.
- Local job? \`wait\` watches it, including \`cmd &\`. NEVER start a \`pgrep\`, \`kill -0\` or \`sleep; check\` poll.
- An elapsed wait shows only new complete output lines: \`<tail src="…" offset=N>\` starts at source line N. \`read\` the source for skipped lines; no \`sleep; tail\` check.
- Need a specific external PID to exit? Run \`pidwait -p PID\` once with a finite timeout. For remote state use its blocking watcher (e.g. \`gh run watch\`); only if none exists, use one bounded remote check in bash. NEVER ask the user to check back later.
{% if endTurn %}
- Nothing left but an expected result or reply? End your turn; its arrival wakes you. Need the result before you can answer? Use \`wait\`.
{% elif untilNews %}
- A wait on your own jobs/services returns only once one finishes or a message arrives.
- A wait for a reply returned with nothing new and nothing else is left? Call \`wait\` right away with no other tool call.
{% elif ladder %}
- A wait returned with nothing new and nothing else is left? Call \`wait\` right away with no other tool call: it then blocks up to {{longest}}, longer with a long-lived prompt cache.
{% else %}
- A wait returned with nothing new and nothing else is left? Call \`wait\` right away with no other tool call: it then blocks up to {{longest}} on your jobs/services.
{% endif %}
{% if externalHost %}Need a shell child's result before your final answer? \`wait\` now; it will not keep the run open.{% else %}Results and messages auto-deliver; quick unattended successes stay in \`proc://\`.{% endif %}`;

/** omp prompts/tools/bash-promoted.md, verbatim. */
export const BASH_PROMOTED_TEMPLATE = `Background jobs from this command:
{% for job in jobs %}- \`proc://{{job.id}}\` — {{job.label}}{% if job.pid %} (pid {{job.pid}}){% endif %}; {{job.deadlineText}}{% if job.streams %}; output: \`proc://{{job.id}}/streams\`{% endif %}
{% endfor %}Need an outcome? Use \`wait\`; NEVER poll by name. Quick unattended successes stay available in \`proc://\`.
{% if interactive %}Unregistered jobs, including \`nohup\`, end with the session.{% else %}These jobs do not keep your final answer open.{% endif %}`;

/** omp prompts/tools/async-result.md, verbatim. */
export const ASYNC_RESULT_TEMPLATE = `<system-notice>
{% if multiple %}{{ jobs | length }} background jobs have completed. Resume your work using the results below.

{% else %}Background job {{ jobs[0].jobId }}{% if jobs[0].namedByCommand %} ({{ jobs[0].headerLabel }}){% endif %} has completed.
Resume your work using the result below.
{% endif %}{% for job in jobs %}{% if multiple %}── Job {{ job.jobId }}{% if job.headerLabel %} ({{ job.headerLabel }}){% endif %} ──
{% endif %}{{ job.result }}{% if job.showAgentUrl %}

Agent: agent://{{ job.agentUrlId }}, history://{{ job.agentUrlId }}{% endif %}{% if job.showHistoryUrl %}

Agent: history://{{ job.agentUrlId }}{% endif %}{% if job.schemaStatus %}

Structured output: {{ job.schemaStatusLabel }}{% if job.schemaError %}: {{ job.schemaError }}{% endif %}{% if job.hasStructuredData %}
- full payload at agent://{{ job.agentUrlId }}, fields via agent://{{ job.agentUrlId }}/<field>[/<index>/…]{% endif %}{% if not job.schemaValid %}{% if job.structuredJson %}
- preview:
\`\`\`json
{{ job.structuredJson }}
\`\`\`{% endif %}{% endif %}{% endif %}

{% endfor %}
</system-notice>`;

/** omp prompts/tools/wait-elapsed.md, verbatim. */
export const WAIT_ELAPSED_TEMPLATE = `{{what}} within {{duration}}. {% if blocking %}{{blocking}} is waiting on you; answer first or start the job it needs.{% elif short %}Do independent work first. Nothing else left? Call \`wait\` again now; it then blocks up to {{top}}.{% elif endTurn and not watchedOnly %}Nothing else left? End your turn: results and messages start your next one.{% else %}Still need the result? Call \`wait\` again; it blocks up to {{top}}.{% endif %}`;

/** omp prompts/tools/wait-idle.md, verbatim. */
export const WAIT_IDLE_TEMPLATE = `<system-notice>
Nothing new after {{waited}} of back-to-back waits.
Do independent work first. {% if endTurn %}Nothing left but an expected result or reply? End your turn.{% else %}Still blocked on your job or an owed reply? Use \`wait\` again.{% endif %}
Elapsed tails show only new complete lines; \`read\` their \`src\` for more. NEVER start a sleep or process-name poll.
</system-notice>`;

/** omp prompts/tools/wait-tail.md, verbatim. */
export const WAIT_TAIL_TEMPLATE = `<tail src="{{src}}" offset={{offset}}>{{lines}}</tail>`;

/** omp prompts/tools/async-notify.md, verbatim. */
export const ASYNC_NOTIFY_TEMPLATE = `<system-notice>
{% for report in reports %}
{% if report.service %}Supervised process {{ report.id }}{% else %}Background job {{ report.id }} ({{ report.command }}){% endif %} {% if report.running %}is still running{% else %}has since ended{% endif %}. Its output matched /{{ report.pattern }}/:
{% for line in report.lines %}
{{ line }}
{% endfor %}
{% if report.omitted %}
… plus {{ report.omitted }} not shown; read proc://{{ report.id }} for the output.
{% endif %}
{% if report.stopped %}
It matched too often: \`notify\` is off for it and later matches are not reported.
{% endif %}
{% endfor %}
</system-notice>`;

/** A bash command on one line, middle elided past the cap (omp session/async-job-delivery.ts). */
export function commandIdentity(command: string): string {
  const oneLine = command.trim().replace(/\r\n|\r|\n/g, "\\n");
  const max = 400;
  if (oneLine.length <= max) return oneLine;
  const keep = max / 2;
  return `${oneLine.slice(0, keep)}…${oneLine.slice(-keep)}`;
}

/** Keep job-authored text from closing or opening a harness tag (omp session/harness-tags.ts). */
export function escapeHarnessTags(text: string): string {
  return text.replace(/<(?=\s*\/?\s*(?:irc|system-[a-z][a-z-]*)(?![\w-]))/gi, "&lt;");
}

/** omp tools/details/bash.ts formatBackgroundNotice. */
export function formatBackgroundNotice(jobId: string, timeoutSec: number | undefined, reason?: string): string {
  const deadline = timeoutSec === undefined ? "no deadline" : `deadline ${timeoutSec}s total`;
  const why = reason ? ` (${reason})` : "";
  return `[backgrounded as ${jobId}${why}, ${deadline}; result arrives as follow-up; never poll]`;
}

/** omp formatDuration (utils/src/format.ts), used by wait reminders and runtime strings. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1_000) return `${Math.floor(ms)}ms`;
  if (ms < 60_000) {
    const tenths = Math.round(ms / 100);
    return tenths < 600 ? `${(tenths / 10).toFixed(1)}s` : "1m";
  }
  if (ms < 3_600_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.floor((ms % 60_000) / 1_000);
    return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(ms / 3_600_000);
  const mins = Math.floor((ms % 3_600_000) / 60_000);
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
}

/** omp async-result.md rendered for a single bash job. */
export function renderAsyncResult(jobId: string, command: string, result: string): string {
  const headerLabel = escapeHarnessTags(commandIdentity(command));
  return `<system-notice>\nBackground job ${escapeHarnessTags(jobId)} (${headerLabel}) has completed.\nResume your work using the result below.\n\n${escapeHarnessTags(result)}\n\n</system-notice>`;
}

/** omp wait-elapsed.md rendered for an elapsed wait. */
export function renderWaitElapsed(options: {
  what: string;
  durationMs: number;
  topMs: number;
  short?: boolean;
  endTurn?: boolean;
  watchedOnly?: boolean;
  blocking?: string;
}): string {
  const duration = formatDuration(options.durationMs);
  const top = formatDuration(options.topMs);
  if (options.blocking) return `${options.what} within ${duration}. ${options.blocking} is waiting on you; answer first or start the job it needs.`;
  if (options.short) return `${options.what} within ${duration}. Do independent work first. Nothing else left? Call \`wait\` again now; it then blocks up to ${top}.`;
  if (options.endTurn && !options.watchedOnly) {
    return `${options.what} within ${duration}. Nothing else left? End your turn: results and messages start your next one.`;
  }
  return `${options.what} within ${duration}. Still need the result? Call \`wait\` again; it blocks up to ${top}.`;
}

/** omp wait.md rendered for pi's bash jobs (no services, subagents or reply waits). */
export function waitDescription(headless: boolean): string {
  const lines = [
    "Wait only when blocked with nothing else to do.",
    "Blocks on background jobs you started.",
    "Nothing you started running? Returns at once.",
    "- MUST wait only on your own jobs.",
    "- Result in, other jobs still running? SHOULD act on it before waiting again.",
    "- Local job? `wait` watches it, including `cmd &`. NEVER start a `pgrep`, `kill -0` or `sleep; check` poll.",
    '- An elapsed wait shows only new complete output lines: `<tail src="…" offset=N>` starts at source line N. `read` the source for skipped lines; no `sleep; tail` check.',
    "- Need a specific external PID to exit? Run `pidwait -p PID` once with a finite timeout. For remote state use its blocking watcher (e.g. `gh run watch`); only if none exists, use one bounded remote check in bash. NEVER ask the user to check back later.",
    headless
      ? "- Need a shell child's result before your final answer? `wait` now; it will not keep the run open."
      : "- Nothing left but an expected result? End your turn; its arrival wakes you. Need the result before you can answer? Use `wait`.",
    headless
      ? "- A wait returned with nothing new and nothing else is left? Call `wait` right away with no other tool call."
      : "- Results auto-deliver; quick unattended successes stay in `job_list` and `job_output`.",
  ];
  return lines.join("\n");
}
