<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img alt="pi-crstian" src="assets/logo-light.svg" width="420">
  </picture>
</p>

# pi-crstian

A personal [pi](https://pi.dev) package: the parts of oh-my-pi I actually use, as extensions on top of upstream pi.

`pi -p` reads stdin when it is not a terminal: close it (`< /dev/null`) in scripts or it waits forever.

## Extensions

### brand: header and footer

In the interactive UI:

- **Header**: the pi-crstian logo (truecolor half blocks, so the tiles stay square) with the version, the active model, the models discovered per provider (`…` while the background refresh runs, `(cache)` / `(down)` when it failed), guards and timebox. Below 90 columns only the mark is drawn. pi's `quietStartup: true` hides any header; use `"header"` to keep it.
- **Footer**, two lines: model, provider and thinking level, folder and git branch; then context use (bar turns violet past 50% and pink past 80%), live tokens per second with a sparkline of the last 12 responses and their mean, input/output/cache tokens, cost, the timebox and other extensions' statuses. Segments drop from the end when the terminal is narrow.

Tokens per second follow [omp-throughput](https://github.com/kajeagentspi/omp-throughput)'s method: estimated from the streamed text (~4 characters per token) while a response streams, then replaced with the provider's output token count when it ends.

There is no custom menu: each extension brings its own commands (`/models`, `/switch`, `/timebox`, `/guards`); pi's own `/model` still works and refreshes discovery.

### roles: /models and /switch (after omp)

A role names what a model is for. `/models` opens the roles hub: pick a role, then a model from a type-to-filter list (and a thinking level for reasoning models); the hub stays open until esc.

| Role | Tag | For |
|---|---|---|
| default | DEFAULT | new sessions; also written to pi's `settings.json` as the default model |
| smol | SMOL | quick, cheap work |
| slow | SLOW | hard problems |
| plan | PLAN | planning and design |
| vision | VISION | images and screenshots |
| commit | COMMIT | commit messages |
| tiny | TINY | session titles (the title extension asks Tiny, then Fast, then the session model) |
| task | TASK | sub-agents: `pi --role task` |

`/switch` changes the model for this session only: no argument opens the picker; `/switch @smol`, `/switch glm:high`, `/switch openrouter/moonshotai/kimi-k3.1-pro` resolve directly (a `:level` on the selector wins over the role's). Fuzzy matches prefer the active provider, never over an exact `provider/id`.

Roles live in `~/.config/pi-crstian/roles.json` (`PI_CRSTIAN_ROLES`). The first run imports omp's `modelRoles` from `~/.omp/agent/config.yml`, keeping the roles above and dropping omp's `:auto`. The footer tags the current model with its role.

### providers: model auto-discovery

Registers OpenAI-compatible providers from `~/.config/pi-crstian/providers.yml` (override with `PI_CRSTIAN_PROVIDERS`).
The file uses the same format as omp's `models.yml`, so it can be copied over:

```bash
bun run import-omp        # copies ~/.omp/agent/models.yml, mode 600
```

For each provider with `discovery: { type: openai-models-list }`:

- startup does not wait for the network: pi starts from the last good list in `~/.cache/pi-crstian/models/` and asks `GET <baseUrl>/models` in the background; when the answer differs, the models are re-registered and the header redraws (`openrouter 16 …` while it runs). Only a provider with nothing cached yet (first run) is fetched before startup, with a 4 s timeout;
- one request per provider at a time: the background refresh and pi's own model refresh (`/model`) share an in-flight or under-a-minute-old answer;
- the context window comes from the override, else from `context_length` / `max_model_len` / `max_input_tokens` in the answer, else 128K;
- models accept text and images unless the config says `input: [text]` (the lists do not say which models take images, and a text-only model just answers an image with an error);
- when the answer mixes `owned_by` values (gateways that route to several upstreams put the upstream there), the `/models` and `/switch` pickers show it as `via <upstream>`; model names stay as they are;
- `maxTokens` never exceeds the context window;
- ids matching `exclude` (default `*embed*`, `*rerank*`, `*whisper*`, `*kokoro*`, `*flux*`, `*-image*`) and entries whose LiteLLM `mode` is not chat are hidden;
- `defaults`, then `modelOverrides.<id>`, then the provider `compat` shape each model; static `models` are always added;
- with `PI_OFFLINE=1` only the cache is used.

See [examples/providers.yml](examples/providers.yml).

### guards: git safety

Runs before every tool call. Secrets and `rm -rf` stay with agent-guard; this covers git.

| Blocked | Why |
|---|---|
| `git push` to `main`/`master` (named, `HEAD:main`, bare push while on main, `--all`, `--mirror`) | everything lands through a PR |
| `--no-verify` / `commit -n` | hooks must run |
| `Co-Authored-By: <AI>`, `Generated with Claude…`, `🤖` in commits, tags, merges, PRs, releases and issues (including `-F` / `--body-file` files and `COMMIT_EDITMSG`) | no AI credits in history |
| removing or overwriting `.gitignore` lines (`sed -i`, `>`, `rm`, `git rm`, `git checkout --`, edit/write tools that drop lines) | appending stays allowed |

Force-pushes and branch/tag deletions ask for a human yes; with no UI (`pi -p`, `hc run`) they are blocked.
The parsing follows `cd`, `git -C`, global git options, env prefixes and `sudo`; it catches slips, not a determined bypass.

### jobs: background commands

Aligned with omp: a bash command ending in a lone `&` becomes a background job and returns its id, and long commands are waited on with `wait` instead of `sleep; tail` or `while pgrep`. Jobs get omp-style slug ids (`sleep-1`, `bun-test`, `cargo-build-2`…). stdout+stderr go to `~/.cache/pi-crstian/jobs/<session-id>/<id>.log` (`PI_CRSTIAN_JOBS_DIR` overrides the base directory). Settled jobs auto-deliver a follow-up (omp's `async-result` notice); quick successful jobs and jobs a wait watched stay silent in `job_list`.

| Tool | What it does |
|---|---|
| `bash` with `cmd &` | Starts the command as a job and returns `[backgrounded as <id>, <deadline>; result arrives as follow-up; never poll]`. `bash` keeps pi's normal behavior otherwise. |
| `job_start { command, cwd?, name? }` | Explicit way to start a detached `bash -lc <command>` job (ideally when a name or cwd is needed). Commands ending in `&` are rejected. |
| `wait { ids?, timeout_s?, until? }` | Waits until the jobs exit (default) or, with `until: "output"`, until new output appears; `timeout_s` defaults to 60 and caps at 600. Returns status, exit code and the new output since the last read, tail-truncated to the last 200 lines / 20 KB with a note. Esc aborts the wait, not the job. `job_wait` remains as a hidden alias. |
| `job_output { id, tail? }` | Shows the current output tail without waiting (default 200 lines, capped at 20 KB) and marks it read. |
| `job_kill { id }` | Sends SIGTERM to the process group, then SIGKILL after 5 seconds. |
| `job_list` | Lists id, name, command, status and runtime. `/jobs` prints the same list. |

While jobs run the footer shows `jobs 2`. On `session_shutdown` every job's process group of the session is killed, and the git guards check both `bash` and `job_start` commands. Job ids, labels and prompt wording (wait, background notice, `async-result` follow-up) are adapted from oh-my-pi (MIT).

### timebox: time and spend budget

```bash
pi --timebox 45m --max-cost 2 "…"      # or PI_TIMEBOX=45m PI_MAX_COST=2
```

- at 50% and 80% of the tighter budget the agent gets a note (status, then "finish the current step and prepare the report");
- at 100% every tool is blocked except reading, `git status/log/diff/show` and `hc send`, and the agent is told to report, to its [herdr](https://herdr.dev) parent when there is one (optional: without herdr the report goes in the final message);
- after a grace period (`PI_TIMEBOX_GRACE`, default 3m) pi stops and the parent gets a `[timebox]` note with the last message.

From herdr, as a background sub-agent:

```bash
hc run --bg --name <name> --cwd <repo> pi --timebox 45m --model <provider>/<model> "<task>. Report with hc send $HC_TERMINAL_ID when done or stuck."
```

### todo: task list with reminders

A `todo` tool for multi-step work, aligned with omp's todo: a phased list (`init` with `list: [{phase, items}]` or flat `items`), tasks addressed by their exact text with ops `start`, `done`, `drop`, `rm`, `append` and `view`. Statuses are `pending`, `in_progress`, `completed` and `abandoned`; at most one task is `in_progress` and finishing one auto-advances to the next. The list lives in the tool results, so branching gets the right list per branch. `/todos` shows it as a Markdown checklist; the footer shows `todo 3/7` while items are open.

Reminders keep small models from skipping steps (wording and budgets from omp):

- when the agent tries to stop with open items it gets a hidden reminder listing them and one more turn (at most three per prompt, never on an aborted or errored run, and never when the closing turn asks the user something);
- 12 successful `bash`/`edit`/`write` results without touching `todo` inject a hidden steering nudge, at most twice per prompt until the list changes.

Headless (`pi -p`, `hc run`), `/todos` just prints the list; no dialog is ever opened without a UI.

### fallback: switch model on rate limits and provider failures

When a turn fails after pi's own retries are exhausted (HTTP 429, rate limit, quota or insufficient credit, overloaded, timeout 408, 5xx), pi-crstian switches to the next available model in the chain and continues the interrupted work once:

```json
{
  "chains": {
    "openrouter/deepseek/deepseek-v4-flash": ["openrouter/qwen/qwen4-35b-a3b", "@smol"],
    "openrouter/*": ["local/*"],
    "*": []
  }
}
```

The file lives at `~/.config/pi-crstian/fallback.json` (`PI_CRSTIAN_FALLBACK` overrides the path); without it there are no chains and fallback does nothing. Chain keys are a model key, a provider wildcard (`"openrouter/*"`, longest `provider/prefix/*` wins) or the `"*"` default. Entries may be model keys, role selectors such as `@smol`, provider wildcards (`"google/*"` swaps the provider and keeps the model id) or a model with a thinking-level suffix (`openrouter/b:low`; a bare entry keeps the failing turn's level). The chain stays pinned to the first failed model across hops, so `a -> [b, c]` tries `c` if `b` also fails, and never revisits a model in the same failure chain. A broken file warns once and turns fallback off.

The switch keeps the thinking level, shows a notification and a footer status, and when the chain is exhausted it stops and says so. It does not switch on user aborts, context overflow, auth errors (401/403), tool errors or a deterministic 4xx (other than 408/429) unless it names a quota, and it understands structured Google RESOURCE_EXHAUSTED errors. The failed model cools down for the longest retry hint found in the response headers (`retry-after`, `retry-after-ms`, `x-ratelimit-reset*`) or the provider error text, defaulting to 60 s, and is skipped while cooling; the next user prompt after the original model's cooldown ends switches back to it. In headless mode (`pi -p`, `hc run`) the messages go to stderr.

### web: web_search and web_fetch

Web access for the agent, marked as untrusted data in every result.

- `web_search { query, count?, recency? }` (default 8, max 20) returns titles, URLs and snippets. Backends, first configured wins: SearXNG (`PI_SEARXNG_URL`, JSON API `/search?format=json`), Brave (`BRAVE_API_KEY`), Tavily (`TAVILY_API_KEY`), then keyless DuckDuckGo HTML. When one fails, the next one is tried and the result says which one answered. Search operators (`site:`, `-site:`, `before:`/`after:`, `inurl:`, `intitle:`, `filetype:`, `"phrase"`, `-term`, `OR`) are parsed and mapped to each backend's native filters or post-filtered; `recency` narrows to day, week, month or year. Query parsing, provider edge cases (SearXNG answers and unresponsive engines, Brave freshness and snippets, Tavily time-filter retry, DuckDuckGo POST form, continuation pages and bot-challenge detection) and the query-operator wording in the tool description follow oh-my-pi (MIT).
- `web_fetch { url, max_chars? }` (default 20000) returns readable text with the page title and final URL: scripts, styles and nav are stripped, headings kept, links written as `text (url)`. JSON and plain text come back as-is, and HTML charset is sniffed from `<meta charset>` when the header omits it. Only `http(s)` URLs, 15 s timeout, stops reading after 2 MB, follows at most 5 redirects.

`web_fetch` refuses loopback, private, CGNAT, link-local and IPv4-mapped private targets, resolving hostnames and pinning the connection to the checked addresses on every redirect hop (no DNS rebinding); `http://2130706433/`-style IPv4 forms are normalized before the check. Internal addresses are reachable only with an explicit opt-in: `PI_CRSTIAN_WEB_ALLOW_PRIVATE=1` or `allow_private: true` in the config file.

Keys can also live in `~/.config/pi-crstian/web.yml` (override with `PI_CRSTIAN_WEB`), with `searxng_url`, `brave_api_key` and `tavily_api_key`; the environment wins. Keys are only sent to their own backend (no redirects for Brave and Tavily) and are redacted from error messages.

```yaml
searxng_url: https://searx.example
brave_api_key: ...
tavily_api_key: ...
allow_private: false
```

### output-schema: schema-valid JSON result for headless runs

```bash
pi -p --output-schema '{"type":"object","properties":{"answer":{"type":"number"}},"required":["answer"]}' "What is 6*7?" < /dev/null
# {"answer":42}
```

The flag takes inline JSON or a path to a schema file, as a JSON Schema or as a JTD (RFC 8927) schema — JTD is converted to JSON Schema before use, as in omp. Without it the extension does nothing.
With it:

- a terminating `final_result` tool is registered with the schema as its parameters, and the system prompt tells the model to finish by calling it exactly once;
- pi validates the arguments against the schema before the call runs (standard JSON Schema semantics, no extra properties unless the schema allows them); invalid arguments come back to the model as the tool result so it can retry, and after 3 failed attempts the run is aborted;
- in print mode (`-p`) stdout carries only the result JSON on one line and the exit code is 0; when the model never produced a valid result, stdout stays empty, the error goes to stderr and the exit code is 3;
- a bad schema (not JSON, not an object schema, file missing) is a clear error on stderr with exit code 2, before any model call; the same happens when a tool allowlist (`--tools` / `--no-tools`) drops `final_result` from the active tools;
- `--mode json` appends the result as an `output_schema_result` session entry (`entry_appended` event); the interactive UI renders the result in the tool card.

The schema itself is parsed and validated with TypeBox's `Value` (already in the dependency tree), so the full JSON Schema vocabulary works: `type`, `properties`, `required`, `items`, `enum`, `additionalProperties`, `anyOf`/`oneOf`/`allOf`/`not`, formats and friends. Extra properties are rejected unless the schema allows them; pi coerces obvious type slips (a `"42"` for a number) before validating, and the recorded result always matches the schema.

## Install

pi itself can come from anywhere: `bun add -g @earendil-works/pi-coding-agent`, npm, or a system package such as the AUR's `pi-coding-agent-bin`. Then, from a checkout:

```bash
bun install
pi install /path/to/pi-crstian
```

Or pin a release:

```bash
pi install git:github.com/crstian19/pi-crstian@v0.2.0
```

Try it without touching your pi config:

```bash
pi --agent-dir "$(mktemp -d)" -ne -e ./extensions/providers/index.ts -e ./extensions/guards/index.ts -e ./extensions/timebox/index.ts --list-models
```

## Staying on the latest pi

pi releases often and a release can change the extension API, so pi is only updated to a version CI has tested with these extensions. The pinned `@earendil-works/pi-coding-agent` in `package.json` is the single source of truth.

1. **CI** (`.github/workflows/ci.yml`) runs the type-check, the tests and `scripts/smoke.mjs`, which starts the pinned pi with every extension against a fake provider.
2. **Renovate** (`renovate.json`) opens one "pi" PR per release. Minor and patch updates merge on their own once CI is green (`platformAutomerge: false`, so Renovate itself waits for the checks; the repo has no branch protection). Majors get the `pi-major` label and wait for a human.
3. **The daily updater** (`scripts/update.ts`, systemd user timer) fast-forwards this checkout to `origin/main` (only on a clean `main` that is not ahead), installs the pinned pi with `bun add -g` when it differs, runs the smoke test against it and rolls back to the previous pi if it fails. It sends a desktop notification and logs to `~/.local/state/pi-crstian/update.log`.

   The updater only installs pi when bun owns it: the `pi` on `PATH` resolves under `~/.bun` (`$BUN_INSTALL`), or there is no pi yet. A pi from a system package (AUR, Homebrew, nix, npm) is never replaced, since a bun copy earlier in `PATH` would shadow it; when its version differs from the pin, the updater only runs the smoke test against it and sends a critical notification if it fails. Update that pi with its own package manager.

```bash
bun run install-updater   # install and start the timer (once)
bun run update            # run it now; add -- --dry-run to only see what it would do
```

With a bun-installed pi, `pi update` installs the latest pi without these checks. To route it through the updater, set `PI_SELF_UPDATE_COMMAND="bun $HOME/Dev/pi-crstian/pi-crstian/scripts/update.ts"` in your shell profile.

## Development

```bash
bun run test     # vitest, includes fast-check property tests
bun run check    # tsc --noEmit
bun run smoke    # start the pinned pi with every extension
```

## Logo

`assets/` holds the lockup and the mark for dark and light backgrounds (`-bg` variants include the background) and a solid `favicon.svg` for small sizes. They are generated, with Lexend converted to paths:

```bash
uv run --with fonttools --with brotli scripts/build-logo.py [path/to/Lexend.woff2]
```

## Releases

[release-please](https://github.com/googleapis/release-please) keeps one release PR open on `main`. It bumps `package.json` and writes `CHANGELOG.md` from the conventional commits since the last tag: while the version is `0.x`, `feat` bumps the minor and `fix` the patch, and a breaking change also bumps the minor. Merging that PR tags `vX.Y.Z` and publishes the GitHub release. Config: `release-please-config.json` and `.release-please-manifest.json`; workflow: `.github/workflows/release-please.yml`.

The release PR is opened with the workflow token, so GitHub does not run CI on it; it only touches the version and the changelog, and CI runs on `main` after the merge.
