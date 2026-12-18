# Changelog

## 0.2.0 (2026-12-18)

First public release.

### Features

* **brand:** startup header and a two-line footer with context, tokens per second, tokens and cost
* **providers:** auto-discover models from OpenAI-compatible providers, start from the cached list and refresh it in the background, hide models that cannot chat
* **roles:** `/models` roles hub and `/switch`, after omp, showing who serves each model in the pickers
* **commands:** native `/timebox` and `/guards`
* **guards:** git safety (pushes to main, `--no-verify`, AI credits, force-push, branch and tag deletion, dropped `.gitignore` lines)
* **timebox:** time and spend budget for a session (`--timebox`, `--max-cost`)
* **title:** name sessions after their first request and show it in the terminal title
* **update:** keep pi on the latest version CI has tested
* **jobs:** background commands with wait, output and kill
* **todo:** task list tool with reminders
* **fallback:** switch model on rate limits and provider failures
* **web:** `web_search` and `web_fetch` tools
* **output-schema:** schema-valid JSON result for headless runs
