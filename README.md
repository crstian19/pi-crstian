<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img alt="pi-crstian" src="assets/logo-light.svg" width="420">
  </picture>
</p>

# pi-crstian

Extensions for [pi](https://pi.dev): model discovery for OpenAI-compatible providers, model roles, git guards, background jobs, a time and cost budget, a todo list, model fallback, web search and schema-checked output. Many of them are ports of [oh-my-pi](https://github.com/can1357/oh-my-pi) features.

## Install

Install pi first, any way you like: `bun add -g @earendil-works/pi-coding-agent`, npm, or a system package such as the AUR's `pi-coding-agent-bin`. Then:

<!-- x-release-please-start-version -->
```bash
pi install git:github.com/crstian19/pi-crstian@v0.2.2
```
<!-- x-release-please-end -->

Or from a local checkout:

```bash
bun install
pi install /path/to/pi-crstian
```

To try it without touching your pi config:

```bash
pi --agent-dir "$(mktemp -d)" -ne -e ./extensions/providers/index.ts -e ./extensions/guards/index.ts --list-models
```

Configuration lives in `~/.config/pi-crstian/`. Every file is optional, and each one can be moved with the environment variable named next to it below.

In scripts, close stdin for `pi -p` (`< /dev/null`), or it waits for input.

## Extensions

### providers: model discovery

Registers OpenAI-compatible providers from `providers.yml` (`PI_CRSTIAN_PROVIDERS`). The format is the same as oh-my-pi's `models.yml`, and `bun run import-omp` copies yours over. See [examples/providers.yml](examples/providers.yml).

Providers with `discovery: { type: openai-models-list }` get their models from `GET <baseUrl>/models`:

- pi starts from the last list cached in `~/.cache/pi-crstian/models/` and refreshes it in the background. Only the first run waits for the network, for up to 4 s.
- The context window comes from `modelOverrides`, then from the list (`context_length`, `max_model_len`, `max_input_tokens`), then defaults to 128K.
- The cost per million tokens, used by the footer and `--max-cost`, comes from `modelOverrides`, then from a `cost` object in the list (`input`, `output`, `cacheRead`, `cacheWrite`, as some LiteLLM-style gateways publish it), then defaults to 0.
- Embedding, rerank, speech and image models are hidden (`exclude` changes the patterns).
- Settings apply in this order: `defaults`, then `modelOverrides.<id>`, then the provider's `compat`. Static `models` are always added.
- `PI_OFFLINE=1` uses only the cache.

### roles: /models and /switch

A role says what a model is for: `default`, `smol` (quick work), `slow` (hard problems), `plan`, `vision`, `commit`, `tiny` (session titles) and `task` (sub-agents, `pi --role task`).

- `/models` assigns a model and a thinking level to each role. `default` is also written to pi's settings.
- `/switch` changes the model for this session only: `/switch @smol`, `/switch glm:high` or a full `provider/model`.

Roles are saved in `roles.json` (`PI_CRSTIAN_ROLES`). On first run they are imported from oh-my-pi's config if there is one.

### guards: git safety

Checked before every tool call:

| Blocked | Why |
|---|---|
| `git push` to `main` or `master` | changes land through a PR |
| `--no-verify`, `commit -n` | hooks must run |
| AI credits (`Co-Authored-By` an AI tool, "Generated with" footers, `🤖`) in commits, tags, PRs, releases and issues | no AI credits in history |
| removing lines from `.gitignore` | appending is fine |

Force-pushes and branch or tag deletions ask for confirmation, and are blocked when there is no UI (`pi -p`). The guards catch mistakes, not someone determined to get around them. `/guards` shows their state.

### jobs: background commands

A `bash` command ending in `&` runs as a background job, and the agent gets the result as a follow-up message instead of polling.

| Tool | What it does |
|---|---|
| `job_start { command, cwd?, name? }` | start a job |
| `wait { ids?, timeout_s?, until? }` | wait for jobs to exit, or for new output with `until: "output"` (default 60 s, max 600 s) |
| `job_output { id, tail? }` | show the latest output |
| `job_kill { id }` | SIGTERM the process group, SIGKILL after 5 s |
| `job_list` | list jobs (also `/jobs`) |

Logs go to `~/.cache/pi-crstian/jobs/` (`PI_CRSTIAN_JOBS_DIR`). Jobs are killed when the session ends.

### timebox: time and cost budget

```bash
pi --timebox 45m --max-cost 2 "…"      # or PI_TIMEBOX=45m PI_MAX_COST=2
```

At 50% and 80% of the budget the agent gets a reminder. At 100% only reading tools stay allowed and the agent is asked to report. After a grace period (`PI_TIMEBOX_GRACE`, default 3m) pi stops. Under [herdr](https://herdr.dev) the report and a `[timebox]` note go to the parent agent:

```bash
hc run --bg --name <name> --cwd <repo> pi --timebox 45m --model <provider>/<model> "<task>. Report with hc send $HC_TERMINAL_ID when done."
```

### todo: task list

A `todo` tool for multi-step work: a list of tasks grouped in phases, one in progress at a time. `/todos` prints it, and the footer shows `todo 3/7`. If the agent tries to stop with open tasks, or works for a long time without updating the list, it gets a reminder.

### mission: a panel with goal, needs and progress

Under [herdr](https://herdr.dev), a panel beside the terminal shows what the focused pi agent is doing, so you do not have to scroll back through the chat:

- **Goal:** worded by the agent, or the session title until then.
- **Needs you:** what only you can decide or do, with the agent's recommendation, and any question open in the terminal.
- **Tasks:** from the `todo` list, with how long each one took.
- **Pull requests:** the ones opened with `gh pr create` or `glab mr create`. Click one to open it.

Only the goal and the needs depend on the model, through a small `mission` tool. The rest comes from the session. The state is one JSON file per terminal in `~/.local/state/pi-crstian/mission/`, readable only by you and dropped after a month. Outside herdr and in headless runs (`pi -p`) the extension stays off.

Install the panel with `bun run install-panel`, then add this block to a `row` of your herdr layout:

```json
{ "id": "mission-control", "type": "block", "content": { "mod": "mission-control" }, "size": { "px": 300 }, "min": 220, "max": 520 }
```

`"ctrl-shift-g": "layout.toggle:mission-control"` in `keys.json` shows and hides it; the `×` in its header hides it too. `pane.go` (`alt-l`) moves the keyboard into the panel, and there:

| Key | What it does |
|---|---|
| `↑` `↓` or `k` `j` | Move through its rows |
| `Enter` | Open the selected pull request |
| `1`-`9`, `o` | Open that pull request, or the first one |
| `Esc`, `←` or `h` | Back to the terminal |
| `q` | Hide the panel |

Agents on machines added with `hc machine add` work too, if the extension is installed there.

### fallback: switch model on rate limits

When a request still fails after pi's retries (429, quota, overload, timeout, 5xx), the next model in the chain takes over and the interrupted turn continues. Chains live in `fallback.json` (`PI_CRSTIAN_FALLBACK`). Without the file, fallback is off.

```json
{
  "chains": {
    "openrouter/deepseek/deepseek-v4-flash": ["openrouter/qwen/qwen4-35b-a3b", "@smol"],
    "openrouter/*": ["local/*"],
    "*": []
  }
}
```

- **Keys** can be a model, a provider wildcard or `*`.
- **Entries** can be models, roles (`@smol`), provider wildcards (`local/*` keeps the model id) or `model:level`.
- **Cooldown:** a failed model cools down for the time the provider asks for (60 s by default), and the session switches back to it once that has passed.
- **No switch** on auth errors, context overflow, user aborts or other 4xx errors.

### web: web_search and web_fetch

- `web_search { query, count?, recency? }` uses the first backend that is configured: SearXNG (`PI_SEARXNG_URL`), Brave (`BRAVE_API_KEY`), Tavily (`TAVILY_API_KEY`), then DuckDuckGo with no key. If one fails, the next one is tried. Operators like `site:`, `-term`, `"phrase"`, `filetype:` and `before:` work on every backend.
- `web_fetch { url, max_chars? }` returns a page as readable text, or JSON and plain text as they are. It takes only `http(s)` URLs, with a 15 s timeout, a 2 MB limit and at most 5 redirects.

`web_fetch` refuses private, loopback and link-local addresses, including after redirects and DNS tricks, unless `PI_CRSTIAN_WEB_ALLOW_PRIVATE=1` is set. Both tools mark their results as untrusted.

Keys can also go in `web.yml` (`PI_CRSTIAN_WEB`). Environment variables win, and each key is only sent to its own backend.

```yaml
searxng_url: https://searx.example
brave_api_key: ...
tavily_api_key: ...
allow_private: false
```

### output-schema: JSON output for scripts

```bash
pi -p --output-schema '{"type":"object","properties":{"answer":{"type":"number"}},"required":["answer"]}' "What is 6*7?" < /dev/null
# {"answer":42}
```

`--output-schema` takes inline JSON or a file path, as JSON Schema or as JTD (RFC 8927). The model has to finish by calling a `final_result` tool whose arguments match the schema. If they do not match, it gets the error back and can try again, up to 3 times.

Exit codes and output:

| Exit code | When | stdout |
|---|---|---|
| 0 | the result matched the schema | the result as one JSON line |
| 2 | the schema is bad | empty |
| 3 | no valid result | empty, the error goes to stderr |

### brand: header and footer

- **Header:** the logo, the version, the active model and the models found per provider.
- **Footer:** the model, folder and branch, context use, tokens per second, tokens and cost, and the status of the other extensions.

## Keeping pi up to date

A new pi release can break the extension API, so `package.json` pins the pi version that CI has tested:

- **CI** runs the type check, the tests and a smoke test that starts pi with every extension.
- **Renovate** opens a PR for each pi release. Minor and patch updates merge on their own once CI passes. Majors wait for a human.
- **An optional daily updater** keeps a bun-installed pi on the pinned version. It rolls back if the smoke test fails, and logs to `~/.local/state/pi-crstian/update.log`. A pi from a system package (AUR, Homebrew, nix, npm) is never replaced: the updater only smoke-tests it and notifies you if it breaks.

  ```bash
  bun run install-updater   # systemd user timer
  bun run update -- --dry-run
  ```

## Development

```bash
bun run test     # vitest, with fast-check property tests
bun run check    # tsc --noEmit
bun run smoke    # start pi with every extension against a fake provider
```

Releases are cut by [release-please](https://github.com/googleapis/release-please) from conventional commits: merging its release PR tags the version and publishes the GitHub release.

The logo in `assets/` is generated with `uv run --with fonttools --with brotli scripts/build-logo.py [Lexend.woff2]`.

## Credits

The roles, jobs, todo, fallback, web and output-schema extensions follow [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT), and parts of their prompts come from it. The tokens-per-second method comes from [omp-throughput](https://github.com/kajeagentspi/omp-throughput).

## License

MIT
