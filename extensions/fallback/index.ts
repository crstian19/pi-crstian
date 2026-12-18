// Adapted from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, 2025-2026 Can Bölük, 2026 Stencil Labs, Inc.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelKey } from "../roles/roles.ts";
import { shared } from "../shared/state.ts";
import {
  classifyFailure,
  Cooldown,
  DEFAULT_COOLDOWN_MS,
  extractRetryHint,
  FallbackChain,
  type FallbackConfig,
  fallbackPath,
  loadFallbackConfig,
} from "./fallback.ts";

type Model = ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>[number];
type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

interface PendingResponse {
  key: string;
  status: number;
  headers?: Record<string, string>;
}

interface FailedTurn {
  key: string;
  errorMessage?: string;
  status?: number;
  retryAfterMs?: number;
}

/**
 * Switches to the next model of a configured chain when a provider rate-limits or
 * fails after pi's own retries are exhausted, continues the interrupted work once,
 * and returns to the original model on the first user prompt after its cooldown.
 */
export default function fallback(pi: ExtensionAPI): void {
  const chain = new FallbackChain();
  const cooldown = new Cooldown(DEFAULT_COOLDOWN_MS);

  let config: FallbackConfig | undefined;
  let configWarning: string | undefined;
  let warningShown = false;
  let ctxRef: ExtensionContext | undefined;
  /** Original model to return to once its cooldown ends. */
  let returnTo: { key: string; endsAt: number; level: ThinkingLevel } | undefined;
  let lastResponse: PendingResponse | undefined;
  let lastFailure: FailedTurn | undefined;
  /** True while this extension calls pi.setModel, so model_select does not treat it as a user choice. */
  let switching = false;

  const notify = (ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info") => {
    const text = `fallback: ${message}`;
    if (ctx.hasUI) ctx.ui.notify(text, type);
    else process.stderr.write(`pi-crstian: ${text}\n`);
  };

  const setStatus = (ctx: ExtensionContext, text: string | undefined) => {
    if (ctx.hasUI) ctx.ui.setStatus("fallback", text);
  };

  const ensureConfig = (ctx: ExtensionContext) => {
    ctxRef = ctx;
    if (!config) {
      const loaded = loadFallbackConfig(fallbackPath(process.env));
      config = loaded.config;
      configWarning = loaded.warning;
    }
    if (configWarning && !warningShown) {
      warningShown = true;
      notify(ctx, configWarning, "warning");
    }
  };

  const providerOf = (key: string): string | undefined => (key.includes("/") ? key.slice(0, key.indexOf("/")) : undefined);

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    ensureConfig(ctx);
    chain.reset();
    cooldown.reset();
    returnTo = undefined;
    lastResponse = undefined;
    lastFailure = undefined;
    setStatus(ctx, undefined);
  });

  pi.on("agent_start", async () => {
    lastResponse = undefined;
  });

  pi.on("after_provider_response", async (event, ctx) => {
    ctxRef = ctx;
    if (!ctx.model) return;
    lastResponse = {
      key: modelKey(ctx.model),
      status: event.status,
      headers: event.headers,
    };
  });

  pi.on("agent_end", async (event, ctx) => {
    ctxRef = ctx;
    const assistant = [...event.messages].reverse().find((m) => m.role === "assistant");
    if (!assistant) return;
    const key = ctx.model ? modelKey(ctx.model) : assistant.provider && assistant.model ? `${assistant.provider}/${assistant.model}` : undefined;
    if (!key) return;
    if (assistant.stopReason !== "error") {
      lastFailure = undefined;
      return;
    }
    const response = lastResponse && lastResponse.key === key ? lastResponse : undefined;
    lastFailure = {
      key,
      errorMessage: assistant.errorMessage,
      status: response && response.status >= 400 ? response.status : undefined,
      retryAfterMs: extractRetryHint(response?.headers, assistant.errorMessage, Date.now()),
    };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    ctxRef = ctx;
    ensureConfig(ctx);

    if (event.outcome === "aborted") {
      lastFailure = undefined;
      return;
    }
    if (event.outcome !== "error") {
      lastFailure = undefined;
      chain.reset();
      return;
    }

    const failure = lastFailure;
    lastFailure = undefined;
    if (!failure) return;
    const currentKey = ctx.model ? modelKey(ctx.model) : failure.key;
    if (currentKey !== failure.key) return;

    const classification = classifyFailure({
      stopReason: "error",
      errorMessage: failure.errorMessage,
      status: failure.status,
      retryAfterMs: failure.retryAfterMs,
      now: Date.now(),
    });
    if (!classification.switchable) {
      chain.reset();
      return;
    }

    const now = Date.now();
    const failedKey = failure.key;
    const failedCooldownEnd = cooldown.mark(failedKey, now, classification.retryAfterMs);
    chain.addFailure(failedKey);

    const available = ctx.modelRegistry.getAvailable() as Model[];
    const roles = shared().roles?.() ?? {};
    const level = pi.getThinkingLevel();
    let next: Model | undefined;
    let nextLevel = level;
    let switched = false;
    for (;;) {
      const target = chain.pickNextTarget(
        failedKey,
        config ?? { chains: {} },
        available,
        roles,
        providerOf(failedKey),
        (key) => cooldown.isCooling(key, now),
      );
      next = target?.model;
      if (!target || !next) break;
      switching = true;
      try {
        switched = await pi.setModel(next);
      } catch {
        switched = false;
      } finally {
        switching = false;
      }
      if (switched) {
        nextLevel = target.level ?? level;
        break;
      }
    }

    if (!next || !switched) {
      setStatus(ctx, "fallback: exhausted");
      notify(ctx, `${failedKey} failed (${classification.kind}); no model left in the chain`, "error");
      chain.reset();
      return;
    }

    const nextKey = modelKey(next);
    pi.setThinkingLevel(nextLevel);
    if (!returnTo) returnTo = { key: failedKey, endsAt: failedCooldownEnd, level };
    setStatus(ctx, `fallback: ${nextKey} (${classification.kind})`);
    notify(ctx, `${failedKey} failed (${classification.kind}); switched to ${nextKey}`, "warning");

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: "fallback",
          content: `The previous model (${failedKey}) failed (${classification.kind}). You are now running on ${nextKey}. Continue the interrupted task from where it stopped; do not repeat work that already completed.`,
          display: false,
        },
      ],
      continue: true,
    };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    ctxRef = ctx;
    ensureConfig(ctx);
    if (event.messageType !== "user") return;

    chain.reset();
    lastFailure = undefined;
    if (!returnTo) return;

    const now = Date.now();
    if (now < returnTo.endsAt) return;
    const target = returnTo;
    returnTo = undefined;

    const available = ctx.modelRegistry.getAvailable() as Model[];
    const model = available.find((m) => modelKey(m) === target.key);
    if (!model) {
      setStatus(ctx, undefined);
      notify(ctx, `cannot return to ${target.key}: model is not available`, "warning");
      return;
    }

    switching = true;
    let ok = false;
    try {
      ok = await pi.setModel(model);
    } catch {
      ok = false;
    } finally {
      switching = false;
    }
    if (!ok) {
      setStatus(ctx, undefined);
      notify(ctx, `cannot return to ${target.key}: no credentials`, "warning");
      return;
    }
    pi.setThinkingLevel(target.level);
    setStatus(ctx, undefined);
    notify(ctx, `back to ${target.key} after cooldown`, "info");
  });

  pi.on("model_select", async () => {
    if (switching) return;
    chain.reset();
    lastFailure = undefined;
    returnTo = undefined;
    if (ctxRef) setStatus(ctxRef, undefined);
  });
}
