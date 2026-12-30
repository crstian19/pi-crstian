# Changelog

## [0.3.0](https://github.com/crstian19/pi-crstian/compare/v0.2.2...v0.3.0) (2026-12-30)


### Features

* **mission:** let the agent say what is done and why something waits ([#18](https://github.com/crstian19/pi-crstian/issues/18)) ([f574ee6](https://github.com/crstian19/pi-crstian/commit/f574ee601985d84c4015ee6724cef6401e11b0e4))
* **mission:** publish goal, needs, tasks and pull requests to a herdr panel ([#17](https://github.com/crstian19/pi-crstian/issues/17)) ([55f440b](https://github.com/crstian19/pi-crstian/commit/55f440b905b2717411b953be17a068e385db8a46))
* **providers:** read model cost from the discovered list ([#1](https://github.com/crstian19/pi-crstian/issues/1)) ([0455c81](https://github.com/crstian19/pi-crstian/commit/0455c81711c5c2e07c2afb3ebff5de7e34ead051))

## [0.2.2](https://github.com/crstian19/pi-crstian/compare/v0.2.1...v0.2.2) (2026-12-21)


### Bug Fixes

* **deps:** pin dependencies ([#6](https://github.com/crstian19/pi-crstian/issues/6)) ([4895946](https://github.com/crstian19/pi-crstian/commit/48959467849fd78ee8f3d150ac69f2f532787d1b))

## [0.2.1](https://github.com/crstian19/pi-crstian/compare/v0.2.0...v0.2.1) (2026-12-21)


### Bug Fixes

* **updater:** never replace a pi installed by a system package ([#2](https://github.com/crstian19/pi-crstian/issues/2)) ([67b5c64](https://github.com/crstian19/pi-crstian/commit/67b5c64089e44c7e89e1e90f687803d3d6a75663))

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
