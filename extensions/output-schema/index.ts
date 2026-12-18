import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Text } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import { type JsonSchema, loadSchema, validate } from "./schema.ts";
import { writeAllSync } from "./stdout.ts";

const TOOL_NAME = "final_result";
const MAX_ATTEMPTS = 3;
const ENTRY_TYPE = "output_schema_result";

/** Best-effort diagnostic on fd 2; a broken stderr must not take the run down. */
const stderr = (message: string) => {
  try {
    writeAllSync(2, `output-schema: ${message}\n`);
  } catch {
    // Nothing useful left to do.
  }
};

/**
 * Schema-valid JSON result for headless runs: `--output-schema <json|path>` registers a
 * terminating `final_result` tool whose parameters are that schema. In print mode (`pi -p`)
 * stdout carries only the result JSON and the exit code is 0; when the model never produced a
 * valid result, stdout stays empty, the error goes to stderr and the exit code is 3. A bad
 * schema, or a tool allowlist that drops `final_result`, exits 2 before any model call.
 * `--mode json` appends the result as an `output_schema_result` session entry; the interactive
 * UI renders it.
 */
export default function outputSchema(pi: ExtensionAPI): void {
  pi.registerFlag("output-schema", {
    type: "string",
    description: "JSON Schema or JTD (inline JSON or a file path) for a machine-readable final result via the final_result tool",
  });

  let schema: JsonSchema | undefined;
  let registered = false;
  /** The valid result of the current run, once the model produced one. */
  let result: unknown;
  let invalidAttempts = 0;
  /** What the last settled run concluded; session_shutdown turns it into stdout + exit code. */
  let outcome: { result?: unknown; failure?: string } | undefined;

  /** Forgets the current run's result and retry counter (session start and every new run). */
  const reset = () => {
    result = undefined;
    invalidAttempts = 0;
  };

  pi.on("session_start", async (_event, _ctx: ExtensionContext) => {
    const flag = pi.getFlag("output-schema");
    if (typeof flag !== "string" || flag.trim() === "") return;

    const loaded = loadSchema(flag);
    if (!loaded.ok) {
      stderr(loaded.error);
      process.exit(2);
    }
    schema = loaded.schema;
    reset();
    if (!registered) {
      registered = true;
      pi.registerTool({
        name: TOOL_NAME,
        label: "Final Result",
        // Wording adapted from omp's subagent completion prompt (prompts/system/subagent-system-prompt.md).
        description:
          "Submit the final result. This is your only way to return a final result: call this exactly once, as your last action, with arguments matching the required JSON Schema. NEVER put the result in plain text or substitute a text summary for the call.",
        promptSnippet: "Return the final structured result and end the run",
        promptGuidelines: [
          `Finish every task by calling ${TOOL_NAME} exactly once, with arguments that validate against its JSON Schema.`,
          `After the ${TOOL_NAME} call, emit no further assistant text.`,
        ],
        // Plain JSON Schema: pi validates tool arguments against it before execute() runs.
        parameters: schema as TSchema,
        async execute(_toolCallId, params: unknown, _signal, _onUpdate, ctx) {
          // A later call must not overwrite the recorded result (and must not abort the run).
          if (result !== undefined) {
            return {
              content: [{ type: "text", text: `A result is already recorded for this run; ignore this ${TOOL_NAME} call.` }],
              details: { ignored: true },
              isError: true,
            };
          }
          const check = validate(schema as JsonSchema, params);
          if (!check.ok) {
            // Retry hint wording adapted from omp's prompts/tools/yield-schema-retry-hint.md.
            const remaining = MAX_ATTEMPTS - invalidAttempts - 1;
            const hint =
              remaining > 0
                ? `Call ${TOOL_NAME} again with the corrected shape — ${remaining} retry attempt(s) remain before the run is set to fail with a schema violation.`
                : `Call ${TOOL_NAME} again with the corrected shape — this is the final retry before the run is set to fail with a schema violation.`;
            return {
              content: [
                { type: "text", text: `Invalid ${TOOL_NAME} arguments, fix them and call ${TOOL_NAME} again:\n${check.errors.join("\n")}\n${hint}` },
              ],
              details: { errors: check.errors },
              isError: true,
            };
          }
          result = params;
          if (ctx.mode === "json") pi.appendEntry(ENTRY_TYPE, result);
          return {
            content: [{ type: "text", text: `Final result recorded: ${JSON.stringify(params)}` }],
            details: params,
            terminate: true,
          };
        },
        renderResult(renderResult, _options, theme) {
          const details = renderResult.details;
          const text = details === undefined ? "no result" : JSON.stringify(details, null, 2);
          return new Text([theme.fg("toolTitle", theme.bold("Final result")), "", ...text.split("\n")].join("\n"), 0, 0);
        },
      });
    }

    // With --tools / --no-tools pi drops final_result from the active tools while the system
    // note still demands it: every run would burn model calls and exit 3 with no hint.
    if (!pi.getActiveTools().includes(TOOL_NAME)) {
      stderr(
        `${TOOL_NAME} is not in the active tools: the tool allowlist (--tools / --no-tools / settings) excludes it. ` +
          `Re-run without the allowlist or include ${TOOL_NAME} in it.`,
      );
      process.exit(2);
    }
  });

  pi.on("before_agent_start", async (event) => {
    if (!schema) return;
    // Every run must produce its own result: a later prompt never inherits an earlier one.
    reset();
    // Note wording adapted from omp's subagent completion prompt (prompts/system/subagent-system-prompt.md).
    return {
      systemPrompt:
        `${event.systemPrompt}\n\n## Structured output\n` +
        `This is your only way to return a final result. You NEVER put the result in plain text or substitute a text summary for the ${TOOL_NAME} call.\n` +
        `Your ${TOOL_NAME} call MUST use exactly this shape — the arguments are the full result object, NEVER a stringified summary:\n` +
        `${JSON.stringify(schema, null, 2)}\n` +
        `Finish by calling ${TOOL_NAME} exactly once; after that call, emit no further assistant text.`,
    };
  });

  // Invalid arguments never reach execute(): pi validates them and returns the errors as the tool
  // result. Count those failures and give up after MAX_ATTEMPTS, unless a result is already
  // recorded (a late invalid call must not abort a run that already has its answer).
  pi.on("tool_execution_end", async (event, ctx) => {
    if (!schema || event.toolName !== TOOL_NAME || !event.isError || result !== undefined) return;
    invalidAttempts++;
    if (invalidAttempts >= MAX_ATTEMPTS) {
      stderr(`gave up after ${MAX_ATTEMPTS} invalid ${TOOL_NAME} attempts`);
      ctx.abort();
    }
  });

  pi.on("message_end", async (event, ctx) => {
    // Print mode only: print mode echoes the final assistant message's text blocks to stdout.
    // A text-only assistant message (no tool calls) ends the run, so in print mode its text can
    // never be part of the contract: strip it and stdout stays reserved for the result JSON.
    if (!schema || ctx.mode !== "print") return;
    const m = event.message as AgentMessage;
    if (m.role !== "assistant" || !Array.isArray(m.content)) return;
    const blocks = m.content;
    if (!blocks.some((b) => b.type === "text") || blocks.some((b) => b.type === "toolCall")) return;
    return { message: { ...m, content: blocks.filter((b) => b.type !== "text") } };
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!schema || ctx.mode !== "print") return;
    // Print mode can run several prompts; each settle records the run's outcome and the last one
    // wins. Nothing is written here: session_shutdown turns the final outcome into stdout once,
    // after every prompt, with pi's normal cleanup intact.
    if (event.aborted) {
      outcome = { failure: "the run was aborted before a valid final result" };
      process.exitCode = 3;
    } else if (result !== undefined) {
      outcome = { result };
      process.exitCode = 0;
    } else {
      outcome = { failure: "the model did not return a valid final result" };
      process.exitCode = 3;
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (!schema || ctx.mode !== "print" || !outcome) return;
    if (outcome.result !== undefined) {
      try {
        writeAllSync(1, `${JSON.stringify(outcome.result)}\n`);
      } catch (error) {
        stderr(`cannot write the result to stdout: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    } else {
      stderr(outcome.failure ?? "the model did not return a valid final result");
    }
    outcome = undefined;
  });
}