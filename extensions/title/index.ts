import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { firstRoleModel } from "../roles/roles.ts";
import { shared } from "../shared/state.ts";
import { cleanTitle, fallbackTitle, titlePrompt } from "./title.ts";

const NAMING_TIMEOUT_MS = 30_000;

/**
 * Names the session after its first request and puts that name in the terminal
 * title, so herdr (tabs, agents panel) shows the task instead of "π - <folder>".
 * pi only shows a session name set by hand (/name); this asks the current model
 * for a short title, with the first words of the request meanwhile and as a
 * fallback. PI_AUTO_TITLE=0 turns it off; a name set by hand always wins.
 */
export default function title(pi: ExtensionAPI): void {
  const off = /^(0|false|no|off)$/i.test(process.env.PI_AUTO_TITLE ?? "");
  let naming = false;
  // Aborted when the session ends or another one starts: pi throws on any use of the
  // old session's pi or ctx, and a late title never belongs to the session shown now.
  let session = new AbortController();
  const endSession = () => {
    session.abort();
    session = new AbortController();
  };

  // pi rewrites the title ("π - name - folder") on session changes and when the
  // name changes; ours goes after it.
  const show = (ctx: ExtensionContext, text: string | undefined) => {
    if (!text || !ctx.hasUI) return;
    const { signal } = session;
    setTimeout(() => {
      if (!signal.aborted) ctx.ui.setTitle(text);
    }, 0);
  };
  const showName = (ctx: ExtensionContext) => show(ctx, pi.getSessionName());

  pi.on("session_start", async (_event, ctx) => {
    endSession();
    naming = false;
    showName(ctx);
  });
  pi.on("session_shutdown", async () => endSession());
  pi.on("session_info_changed", async (_event, ctx) => showName(ctx));

  const askModel = async (ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>, prompt: string, signal: AbortSignal): Promise<string | undefined> => {
    try {
      const reply = await ctx.modelRegistry.complete(
        model,
        { messages: [{ role: "user", content: [{ type: "text", text: titlePrompt(prompt) }], timestamp: Date.now() }] },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(NAMING_TIMEOUT_MS)]), maxTokens: 2048 },
      );
      const text = reply.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      return cleanTitle(text);
    } catch {
      return undefined;
    }
  };

  // A one-liner job: the Tiny role's model, then Fast's (set in /models); if that one
  // fails or is not set, the session's own model.
  const ask = async (ctx: ExtensionContext, prompt: string, signal: AbortSignal): Promise<string | undefined> => {
    const own = ctx.model; // read now: ctx may be gone after the first await
    const roleModel = firstRoleModel(["tiny", "smol"], ctx.modelRegistry.getAvailable(), shared().roles?.() ?? {});
    if (roleModel) {
      const title = await askModel(ctx, roleModel as NonNullable<ExtensionContext["model"]>, prompt, signal);
      if (title || signal.aborted || !own || (roleModel.provider === own.provider && roleModel.id === own.id)) return title;
    }
    return own ? askModel(ctx, own, prompt, signal) : undefined;
  };

  pi.on("before_agent_start", async (event, ctx) => {
    if (off || naming || event.messageType !== "user" || pi.getSessionName()) return;
    const prompt = event.prompt;
    const quick = fallbackTitle(prompt);
    if (!quick) return;
    naming = true;
    const { signal } = session;
    show(ctx, quick);
    // Not awaited: naming must never hold up the run.
    void ask(ctx, prompt, signal).then((name) => {
      if (signal.aborted) return; // the session ended or another one started meanwhile
      if (pi.getSessionName()) return; // named by hand meanwhile
      pi.setSessionName(name ?? quick);
    });
  });
}
