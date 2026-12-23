// Adapted test cases from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, 2025-2026 Can Bölük, 2026 Stencil Labs, Inc.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ASYNC_JOB_LABEL_MAX_CHARS,
  DEFAULT_OUTPUT_LIMITS,
  endsWithBackgroundOperator,
  formatAsyncJobLabel,
  formatRuntime,
  JobRegistry,
  renderTail,
  tailWindow,
} from "../extensions/jobs/jobs.ts";
import {
  deriveBashJobSlug,
  deriveEvalJobSlug,
  deriveJobSlug,
  sanitizeJobSlug,
} from "../extensions/jobs/job-id.ts";

describe("endsWithBackgroundOperator", () => {
  it.each([
    ["sleep 5 &", true],
    ["sleep 5&", true],
    ["sleep 5 &   ", true],
    ["npm run dev > out.log 2>&1 &", true],
    ["cmd & # run in background", true],
    ["a && b", false],
    ["a && b &", true],
    ["a & b", false],
    ["echo \"&\"", false],
    ["echo '&'", false],
    ["echo \\&", false],
    ["echo \"a & b\"", false],
    ["cmd 2>&1", false],
    ["cmd &> out.log", false],
    ["cmd >& out.log", false],
    ["cmd &&", false],
    ["cmd |&", false],
    ["cmd & # comment", true],
    ["echo '&' && true", false],
    ["cmd # &", false],
  ])("%j → %s", (command, expected) => {
    expect(endsWithBackgroundOperator(command)).toBe(expected);
  });

  it("trailing whitespace never changes the decision", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (command) => {
        const expected = endsWithBackgroundOperator(command);
        expect(endsWithBackgroundOperator(`${command} \t\n`)).toBe(expected);
      }),
    );
  });

  it("quoted ampersands never look like a background operator", async () => {
    const content = fc.string({ maxLength: 40 }).filter((s) => !/[\\"']/.test(s));
    await fc.assert(
      fc.property(content, (s) => {
        expect(endsWithBackgroundOperator(`echo "${s}" &`)).toBe(true);
        expect(endsWithBackgroundOperator(`echo "${s}&"`)).toBe(false);
        expect(endsWithBackgroundOperator(`echo '${s}&'`)).toBe(false);
      }),
    );
  });

  it("appending a lone & to any safe command is detected, appending && true is not", async () => {
    const pieces = fc.array(fc.constantFrom("echo", "value", "&&", "||", ";", "|", "'&'", '"&"', "2>&1"), { maxLength: 8 });
    await fc.assert(
      fc.property(pieces, (parts) => {
        const command = parts.join(" ") || "true";
        expect(endsWithBackgroundOperator(`${command} &`)).toBe(true);
        expect(endsWithBackgroundOperator(`${command} && true`)).toBe(false);
      }),
    );
  });
});

describe("tailWindow", () => {
  it("leaves short output untouched", () => {
    const result = tailWindow("one\ntwo\n", { maxLines: 10, maxBytes: 100 });
    expect(result).toEqual({ text: "one\ntwo\n", truncated: false, omittedBytes: 0 });
  });

  it("keeps the last lines and says something when truncated", () => {
    const text = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = tailWindow(text, { maxLines: 200, maxBytes: DEFAULT_OUTPUT_LIMITS.maxBytes });
    expect(result.truncated).toBe(true);
    expect(result.text.split("\n")).toHaveLength(200);
    expect(result.text.startsWith("line 301\n")).toBe(true);
    expect(result.text.endsWith("line 500")).toBe(true);
    expect(renderTail(text, { maxLines: 200, maxBytes: DEFAULT_OUTPUT_LIMITS.maxBytes })).toMatch(/^\[output truncated:/);
  });

  it("keeps the last bytes and never splits a UTF-8 character", () => {
    const text = "😀".repeat(20);
    const result = tailWindow(text, { maxLines: 200, maxBytes: 10 });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(10);
    expect(result.text.endsWith("😀")).toBe(true);
    expect(text.endsWith(result.text)).toBe(true);
  });

  it("keeps trailing newlines with their lines", () => {
    const text = "line1\nline2\nline3\nline4\nline5\n";
    const result = tailWindow(text, { maxLines: 2, maxBytes: 1000 });
    expect(result.text).toBe("line4\nline5\n");
  });

  it("is a suffix within both limits", async () => {
    const unit = fc.constantFrom("a", "b", "é", "😀", "\n", " ", "line");
    const text = fc.array(unit, { maxLength: 300 }).map((parts) => parts.join(""));
    const limits = fc.record({
      maxLines: fc.integer({ min: 1, max: 30 }),
      maxBytes: fc.integer({ min: 1, max: 300 }),
    });
    await fc.assert(
      fc.property(text, limits, (input, { maxLines, maxBytes }) => {
        const result = tailWindow(input, { maxLines, maxBytes });
        expect(input.endsWith(result.text)).toBe(true);
        expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(maxBytes);
        const countLines = (value: string) => (value.match(/[^\n]*\n|[^\n]+$/g) ?? []).length;
        expect(countLines(result.text)).toBeLessThanOrEqual(maxLines);
        if (!result.truncated) {
          expect(result.text).toBe(input);
          expect(Buffer.byteLength(input)).toBeLessThanOrEqual(maxBytes);
          expect(countLines(input)).toBeLessThanOrEqual(maxLines);
        }
        const again = tailWindow(result.text, { maxLines, maxBytes });
        expect(again.text).toBe(result.text);
      }),
    );
  });
});

describe("JobRegistry", () => {
  it("allocates omp slug ids and resets after clear", () => {
    const registry = new JobRegistry();
    expect(registry.start({ command: "echo a", cwd: "/tmp" }, 100).id).toBe("echo-a");
    expect(registry.start({ command: "echo b", cwd: "/tmp", name: "dev" }, 200).id).toBe("echo-b");
    expect(registry.all().map((job) => job.id)).toEqual(["echo-a", "echo-b"]);
    expect(registry.running()).toHaveLength(2);
    registry.reset();
    expect(registry.start({ command: "echo c", cwd: "/tmp" }, 300).id).toBe("echo-c");
  });

  it("numbers one-word slugs from 1 and leaves two-word ids distinct before suffixing", () => {
    const registry = new JobRegistry();
    expect(registry.start({ command: "sleep 5", cwd: "/tmp" }, 1).id).toBe("sleep-1");
    expect(registry.start({ command: "sleep 5", cwd: "/tmp" }, 2).id).toBe("sleep-2");
    expect(registry.start({ command: "cargo build", cwd: "/tmp" }, 3).id).toBe("cargo-build");
    expect(registry.start({ command: "cargo build --release", cwd: "/tmp" }, 4).id).toBe("cargo-build-2");
  });

  it("never recycles a used auto id, and accepts an explicit preferred id", () => {
    const registry = new JobRegistry();
    const first = registry.start({ command: "cargo test", cwd: "/tmp" }, 1);
    registry.complete(first.id, { exitCode: 0, signal: null }, 2);
    expect(registry.start({ command: "cargo test", cwd: "/tmp" }, 3).id).toBe("cargo-test-2");
    expect(registry.start({ command: "sleep 1", cwd: "/tmp", id: "build" }, 4).id).toBe("build");
    expect(registry.start({ command: "sleep 1", cwd: "/tmp", id: "build" }, 5).id).toBe("build-2");
  });

  it("truncates a long command into one bounded label line", () => {
    const label = formatAsyncJobLabel(`echo ${"x ".repeat(100)}\n  more`);
    expect(label.length).toBeLessThanOrEqual(ASYNC_JOB_LABEL_MAX_CHARS);
    expect(label.endsWith("...")).toBe(true);
    expect(label).not.toContain("\n");
    expect(formatAsyncJobLabel("  echo   hello\nworld  ")).toBe("echo hello world");
  });

  it("moves running jobs to exited, killed or failed once", () => {
    const registry = new JobRegistry();
    const one = registry.start({ command: "true", cwd: "/tmp" }, 1000);
    expect(registry.complete(one.id, { exitCode: 0, signal: null }, 2500)).toMatchObject({
      status: "exited",
      exitCode: 0,
      signal: null,
      endedAt: 2500,
    });
    expect(registry.complete(one.id, { exitCode: 1, signal: null }, 3000)).toBeUndefined();
    expect(registry.get(one.id)?.exitCode).toBe(0);
    expect(formatRuntime(1500)).toBe("1.5s");

    const two = registry.start({ command: "sleep 1", cwd: "/tmp" }, 1000);
    expect(registry.complete(two.id, { exitCode: null, signal: "SIGTERM" }, 2000)).toMatchObject({
      status: "killed",
      exitCode: null,
      signal: "SIGTERM",
    });

    const three = registry.start({ command: "bad", cwd: "/tmp" }, 1000);
    expect(registry.fail(three.id, 1500)).toMatchObject({ status: "failed", endedAt: 1500 });
    expect(registry.running()).toHaveLength(0);
  });

  it("only moves the read cursor forward", () => {
    const registry = new JobRegistry();
    const job = registry.start({ command: "echo hi", cwd: "/tmp" }, 0);
    registry.markRead(job.id, 10);
    registry.markRead(job.id, 4);
    expect(registry.get(job.id)?.readOffset).toBe(10);
  });

  it("formats minutes and seconds", () => {
    expect(formatRuntime(500)).toBe("0.5s");
    expect(formatRuntime(65_000)).toBe("1m5s");
    expect(formatRuntime(120_000)).toBe("2m");
  });
});


describe("deriveBashJobSlug (omp job-id cases)", () => {
  it.each([
    ["cargo build --release", "cargo-build"],
    ["cargo nextest run", "cargo-nextest"],
    ["cargo +nightly clippy --workspace", "cargo-clippy"],
    ["bun test packages/coding-agent/test/foo.test.ts", "bun-test"],
    ["bun run check", "bun-check"],
    ["npm run build", "npm-build"],
    ["uv run pytest tests/test_auth.py", "uv-pytest"],
    ["git -C /work/pi status", "git-status"],
    ["gh pr checks 2817 --watch", "gh-pr"],
    ["python3 scripts/benchmark.py --runs 5", "python3-benchmark"],
    ["python3 -m pytest -q", "python3-pytest"],
    ["./scripts/install-tests/run-ci.sh", "run-ci"],
    ["cd packages/coding-agent && RUST_LOG=debug cargo test", "cargo-test"],
    ["set -euo pipefail\nexport FOO=1\npytest -q", "pytest"],
    ["nohup env FOO=1 timeout -s TERM 30s make test", "make-test"],
    ['bash -lc "cd /tmp && npm run lint"', "npm-lint"],
    ["sleep 2 && echo slow-finished", "sleep"],
    ["sleep 30s", "sleep"],
    ["curl -fsSL https://example.com/install.sh", "curl"],
    ['echo "hello world" | tee out.log', "echo"],
    ['for f in *.ts; do wc -l "$f"; done', "sh"],
    ["if true; then echo ok; fi", "sh"],
    ["> /tmp/out cargo check 2>&1", "cargo-check"],
    ["# comment only\ncd /tmp", "bash"],
    ["", "bash"],
  ])("derives %s from %j", (command, expected) => {
    const slug = deriveBashJobSlug(command);
    expect(slug).toBe(expected);
    expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)?$/);
  });

  it("derives eval, sanitized and generic slugs like omp", () => {
    expect(deriveEvalJobSlug("Parse the JSON logs", "python")).toBe("parse-json");
    expect(deriveEvalJobSlug("Benchmark", "js")).toBe("benchmark");
    expect(deriveEvalJobSlug(undefined, "python")).toBe("eval-py");
    expect(deriveEvalJobSlug("...", "js")).toBe("eval-js");
    expect(sanitizeJobSlug("VeryLongFirstSegmentName_SecondLongSegmentName_Third")).toBe("verylongfirsts-secondlongsegm");
    expect(sanitizeJobSlug("///:::")).toBeUndefined();
    expect(deriveJobSlug("eval", "analyze the traces")).toBe("analyze-traces");
    expect(deriveJobSlug("task", "...")).toBe("task");
  });
});
