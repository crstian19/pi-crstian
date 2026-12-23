import * as fc from "fast-check";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import web from "../extensions/web/index.ts";
import {
  buildBraveRequest,
  buildDuckDuckGoRequest,
  buildSearxngRequest,
  buildTavilyRequest,
  clampCount,
  clampMaxChars,
  decodeEntities,
  DEFAULT_FETCH_CHARS,
  DEFAULT_SEARCH_COUNT,
  extractAttr,
  extractTitle,
  FETCH_TIMEOUT_MS,
  fetchPage,
  formatFetchOutcome,
  assertUrlAllowed,
  formatSearchOutcome,
  htmlToText,
  isAllowedUrl,
  isPrivateAddress,
  isPublicAddress,
  loadWebConfig,
  parseAddress,
  MAX_FETCH_BYTES,
  MAX_REDIRECTS,
  MAX_SEARCH_COUNT,
  parseBraveResponse,
  parseDuckDuckGoHtml,
  parseSearxngResponse,
  parseTavilyResponse,
  parseWebConfig,
  redactSecrets,
  resolveBackends,
  resolveDuckDuckGoUrl,
  resolveRedirectUrl,
  searchWeb,
  UNTRUSTED_NOTE,
  validateUrl,
  webAllowsPrivate,
  localeToKl,
} from "../extensions/web/web.ts";
import {
  applyQueryConstraints,
  formatQuery,
  formatScraperQuery,
  GOOGLE_QUERY_SYNTAX,
  parseSearchQuery,
  scopeConstraints,
} from "../extensions/web/query.ts";

const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("config", () => {
  it("parses snake_case, camelCase and env-style keys", () => {
    expect(parseWebConfig("searxng_url: http://searx.local\nbrave_api_key: b1\ntavily_api_key: t1\n")).toEqual({
      searxngUrl: "http://searx.local",
      braveApiKey: "b1",
      tavilyApiKey: "t1",
    });
    expect(parseWebConfig("searxngUrl: http://a\nbraveApiKey: b\ntavilyApiKey: t\n")).toEqual({
      searxngUrl: "http://a",
      braveApiKey: "b",
      tavilyApiKey: "t",
    });
    expect(parseWebConfig("PI_SEARXNG_URL: http://b\nBRAVE_API_KEY: c\nTAVILY_API_KEY: d\n")).toEqual({
      searxngUrl: "http://b",
      braveApiKey: "c",
      tavilyApiKey: "d",
    });
    expect(parseWebConfig("brave_api_key: ''\nsearxng_url: '  '\n")).toEqual({
      searxngUrl: undefined,
      braveApiKey: undefined,
      tavilyApiKey: undefined,
    });
  });

  it("rejects a config that is not a mapping", () => {
    expect(() => parseWebConfig("- a\n- b\n")).toThrow(/mapping/);
  });

  it("loads the file from PI_CRSTIAN_WEB and ignores a missing one", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-web-config-"));
    const file = join(dir, "web.yml");
    writeFileSync(file, "brave_api_key: from-file\n");
    expect(loadWebConfig({ PI_CRSTIAN_WEB: file })).toEqual({ searxngUrl: undefined, braveApiKey: "from-file", tavilyApiKey: undefined });
    expect(loadWebConfig({ PI_CRSTIAN_WEB: join(dir, "missing.yml") })).toEqual({});
    const broken = join(dir, "broken.yml");
    writeFileSync(broken, "- not a mapping\n");
    expect(loadWebConfig({ PI_CRSTIAN_WEB: broken })).toEqual({});
  });

  it("orders backends searxng, brave, tavily, duckduckgo and lets env win over the file", () => {
    const config = { searxngUrl: "http://file-searx", braveApiKey: "file-brave", tavilyApiKey: "file-tavily" };
    expect(resolveBackends(config, {})).toEqual([
      { name: "searxng", url: "http://file-searx" },
      { name: "brave", apiKey: "file-brave" },
      { name: "tavily", apiKey: "file-tavily" },
      { name: "duckduckgo" },
    ]);
    expect(resolveBackends(config, { PI_SEARXNG_URL: "http://env-searx", BRAVE_API_KEY: "env-brave", TAVILY_API_KEY: "env-tavily" })).toEqual([
      { name: "searxng", url: "http://env-searx" },
      { name: "brave", apiKey: "env-brave" },
      { name: "tavily", apiKey: "env-tavily" },
      { name: "duckduckgo" },
    ]);
    expect(resolveBackends({}, {})).toEqual([{ name: "duckduckgo" }]);
  });

  it("redacts secrets from messages", () => {
    expect(redactSecrets("failed with key sk-123 and sk-456", ["sk-123", undefined, ""])).toBe("failed with key [redacted] and sk-456");
  });

  it("reads the allow_private opt-in from config or env", () => {
    expect(parseWebConfig("allow_private: true\n")).toMatchObject({ allowPrivate: true });
    expect(parseWebConfig("allowPrivate: false\n")).toMatchObject({ allowPrivate: false });
    expect(parseWebConfig("PI_CRSTIAN_WEB_ALLOW_PRIVATE: 1\n")).toMatchObject({ allowPrivate: true });
    expect(webAllowsPrivate({}, {})).toBe(false);
    expect(webAllowsPrivate({}, { PI_CRSTIAN_WEB_ALLOW_PRIVATE: "0" })).toBe(false);
    expect(webAllowsPrivate({}, { PI_CRSTIAN_WEB_ALLOW_PRIVATE: "1" })).toBe(true);
    expect(webAllowsPrivate({ allowPrivate: true }, {})).toBe(true);
    // Env wins over the config file, including a falsy override of allow_private: true.
    expect(webAllowsPrivate({ allowPrivate: true }, { PI_CRSTIAN_WEB_ALLOW_PRIVATE: "0" })).toBe(false);
    expect(webAllowsPrivate({ allowPrivate: true }, { PI_CRSTIAN_WEB_ALLOW_PRIVATE: "false" })).toBe(false);
    expect(webAllowsPrivate({ allowPrivate: true }, { PI_CRSTIAN_WEB_ALLOW_PRIVATE: "no" })).toBe(false);
    expect(webAllowsPrivate({ allowPrivate: true }, { PI_CRSTIAN_WEB_ALLOW_PRIVATE: "off" })).toBe(false);
  });
});

describe("limits", () => {
  it("clamps search count to 1..20 with default 8", () => {
    expect(clampCount(undefined)).toBe(DEFAULT_SEARCH_COUNT);
    expect(clampCount(Number.NaN)).toBe(DEFAULT_SEARCH_COUNT);
    expect(clampCount(0)).toBe(1);
    expect(clampCount(-3)).toBe(1);
    expect(clampCount(5.9)).toBe(5);
    expect(clampCount(20)).toBe(MAX_SEARCH_COUNT);
    expect(clampCount(999)).toBe(MAX_SEARCH_COUNT);
  });

  it("clamps max_chars with default 20000", () => {
    expect(clampMaxChars(undefined)).toBe(DEFAULT_FETCH_CHARS);
    expect(clampMaxChars(0)).toBe(1);
    expect(clampMaxChars(12.8)).toBe(12);
    expect(clampMaxChars(5000)).toBe(5000);
  });

  it("exposes the documented fetch limits", () => {
    expect(FETCH_TIMEOUT_MS).toBe(15_000);
    expect(MAX_FETCH_BYTES).toBe(2 * 1024 * 1024);
    expect(MAX_REDIRECTS).toBe(5);
  });
});

describe("URL validation", () => {
  it.each(["https://example.com", "http://example.com/a?b=1#c", "HTTP://EXAMPLE.COM", "  https://example.com/x  "])("accepts %s", (url) => {
    expect(isAllowedUrl(url)).toBe(true);
    expect(validateUrl(url).protocol.startsWith("http")).toBe(true);
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<h1>x</h1>",
    "ftp://example.com/x",
    "mailto:a@b.c",
    "about:blank",
    "blob:https://example.com/1",
    "//example.com/x",
    "/relative",
    "not a url",
    "",
    "   ",
  ])("rejects %s", (url) => {
    expect(isAllowedUrl(url)).toBe(false);
    expect(() => validateUrl(url)).toThrow();
  });

  it("property: anything accepted is http(s) with a host", async () => {
    await fc.assert(
      fc.property(fc.string(), (input) => {
        if (!isAllowedUrl(input)) return;
        const url = validateUrl(input);
        expect(["http:", "https:"]).toContain(url.protocol);
        expect(url.hostname.length).toBeGreaterThan(0);
      }),
      { numRuns: 500 },
    );
  });

  it("property: forbidden schemes are never accepted, whatever follows", async () => {
    const schemes = ["file", "javascript", "data", "vbscript", "about", "blob", "ftp", "ws", "wss", "mailto", "jar"];
    await fc.assert(
      fc.property(fc.constantFrom(...schemes), fc.string(), (scheme, rest) => {
        expect(isAllowedUrl(`${scheme}:${rest}`)).toBe(false);
        expect(isAllowedUrl(`  ${scheme.toUpperCase()}:${rest}`)).toBe(false);
        expect(() => validateUrl(`${scheme}:${rest}`)).toThrow();
      }),
      { numRuns: 500 },
    );
  });

  it("resolves redirects relative to the current URL and refuses other schemes", () => {
    expect(resolveRedirectUrl("https://a.example/x", "/y")).toBe("https://a.example/y");
    expect(resolveRedirectUrl("https://a.example/x", "https://b.example/z")).toBe("https://b.example/z");
    expect(() => resolveRedirectUrl("https://a.example/x", "file:///etc/passwd")).toThrow(/scheme/);
    expect(() => resolveRedirectUrl("https://a.example/x", "javascript:alert(1)")).toThrow(/scheme/);
    expect(() => resolveRedirectUrl("https://a.example/x", "")).toThrow(/Location/);
  });
});

describe("private address guard", () => {
  it.each([
    "127.0.0.1",
    "127.255.255.255",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.0.255",
    "192.168.0.1",
    "198.18.0.1",
    "198.19.255.254",
    "100.64.0.1",
    "100.127.255.255",
    "169.254.169.254",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "febf::1",
    "fec0::1",
    "feff::1",
    "ff00::1",
    "2001::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2002:7f00:1::",
    "2002:a00:1::",
    "2002:c0a8:101::",
    "2002:a9fe:a9fe::",
    "64:ff9b::a00:1",
    "64:ff9b:1:7f00:0:100::",
    "64:ff9b:1:a00:0:100::",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:192.168.1.1",
    "::ffff:100.64.0.1",
    "[::ffff:127.0.0.1]",
    "fe80::1%eth0",
  ])("treats %s as private", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    "93.184.216.34",
    "1.1.1.1",
    "8.8.8.8",
    "172.15.0.1",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "192.0.1.1",
    "198.17.255.255",
    "198.20.0.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2002:5db8:d822::",
    "64:ff9b:1:5db8:00d8:2200::",
    "::ffff:93.184.216.34",
  ])(
    "treats %s as public",
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it("parses IPv4, IPv6, compressed and embedded forms", () => {
    expect(parseAddress("1.2.3.4")).toEqual({ family: 4, bytes: [1, 2, 3, 4] });
    expect(parseAddress("::1")?.family).toBe(6);
    expect(parseAddress("::ffff:1.2.3.4")?.bytes.slice(12)).toEqual([1, 2, 3, 4]);
    expect(parseAddress("not-an-ip")).toBeUndefined();
    expect(parseAddress("1.2.3.999")).toBeUndefined();
    expect(parseAddress("1:2:3:4:5:6:7:8:9")).toBeUndefined();
  });

  it("normalizes decimal, octal and hex IPv4 forms through the URL parser and refuses them", async () => {
    for (const url of ["http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://127.1/", "http://0/"]) {
      await expect(assertUrlAllowed(url)).rejects.toThrow(/private|blocked/i);
    }
    expect((await assertUrlAllowed("http://1572395042/")).hostname).toBe("93.184.216.34");
  });

  it("refuses a redirect to a hostname that resolves to a private address", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url === "https://93.184.216.34/") return new Response(null, { status: 302, headers: { location: "https://internal.example/admin" } });
      return new Response("SECRET", { headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch;
    const lookup = async (host: string) => (host === "internal.example" ? ["192.168.1.20"] : ["93.184.216.34"]);
    await expect(fetchPage("https://93.184.216.34/", { fetchImpl, lookup })).rejects.toThrow(/private|blocked/i);
    expect(calls).toEqual(["https://93.184.216.34/"]);
  });

  it("property: every IPv4 and IPv4-mapped address in the blocked ranges is refused", async () => {
    const referencePrivate = ([a, b, c]: number[]) =>
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224;
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), (a, b, c, d) => {
        const bytes = [a, b, c, d];
        const addr = bytes.join(".");
        const expectedPrivate = referencePrivate(bytes);
        expect(isPrivateAddress(addr)).toBe(expectedPrivate);
        expect(isPublicAddress(addr)).toBe(!expectedPrivate);
        expect(isPrivateAddress(`[::ffff:${addr}]`)).toBe(expectedPrivate);
        expect(isPrivateAddress(`::ffff:${(((a << 8) | b) >>> 0).toString(16)}:${(((c << 8) | d) >>> 0).toString(16)}`)).toBe(expectedPrivate);
      }),
      { numRuns: 500 },
    );
  });

  it("property: odd IPv4 forms of blocked addresses are never accepted by assertUrlAllowed", async () => {
    const referencePrivate = ([a, b, c]: number[]) =>
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224;
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), async (a, b, c, d) => {
        const bytes = [a, b, c, d];
        const n = (((a << 24) | (b << 16) | (c << 8) | d) >>> 0).toString();
        const url = `http://${n}/`;
        const normalized = new URL(url).hostname;
        const expectedPrivate = referencePrivate(normalized.split(".").map(Number));
        let accepted = true;
        try {
          await assertUrlAllowed(url);
        } catch {
          accepted = false;
        }
        expect(accepted).toBe(!expectedPrivate);
      }),
      { numRuns: 200 },
    );
  });

  it("property: 6to4 and local-use NAT64 embed the IPv4 address and follow the same guard", async () => {
    const v4 = (bytes: number[]) => bytes.join(".");
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        (a, b, c, d) => {
          const bytes = [a, b, c, d];
          const expected = isPrivateAddress(v4(bytes));
          const sixToFour = `2002:${hex(a)}${hex(b)}:${hex(c)}${hex(d)}::`;
          expect(isPrivateAddress(sixToFour)).toBe(expected);
          // RFC 6052 /48 embedding: bytes 6-7 = a.b, byte 8 = u, bytes 9-10 = c.d.
          const nat64Literal = `64:ff9b:1:${hex(a)}${hex(b)}:00${hex(c)}:${hex(d)}00::`;
          expect(isPrivateAddress(nat64Literal)).toBe(expected);
          expect(isPrivateAddress(`fec0:${hex(a)}${hex(b)}::1`)).toBe(true);
          expect(isPrivateAddress(`2001:0:${hex(a)}${hex(b)}::1`)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("property: IPv6 ULA, link-local and multicast addresses are always refused", async () => {
    const ipv6 = (bytes: number[]) => {
      const groups: string[] = [];
      for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
      return groups.join(":");
    };
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 14, maxLength: 14 }), async (rest) => {
        for (const first of [
          [0xfc, rest[0]],
          [0xfd, rest[0]],
          [0xfe, 0x80 | (rest[0] & 0x3f)],
          [0xff, rest[0]],
        ]) {
          const bytes = [...first, ...rest.slice(1)];
          const literal = ipv6(bytes);
          expect(isPrivateAddress(literal)).toBe(true);
          await expect(assertUrlAllowed(`http://[${literal}]/`)).rejects.toThrow(/private|blocked/i);
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("HTML helpers", () => {
  it("decodes named and numeric entities", () => {
    expect(decodeEntities("a &amp; b &lt;c&gt; &#39;d&#x27; &nbsp;&mdash;")).toBe("a & b <c> 'd' \u00a0—");
    expect(decodeEntities("&unknown; &#0; &#x110000;")).toBe("&unknown; &#0; &#x110000;");
  });

  it("extracts attributes with double, single or no quotes", () => {
    expect(extractAttr(' class="result__a" href="https://a/?x=1&amp;y=2"', "href")).toBe("https://a/?x=1&y=2");
    expect(extractAttr(" href='https://b' data-x=1", "data-x")).toBe("1");
    expect(extractAttr(' class="x"', "href")).toBeUndefined();
  });

  it("extracts the title", () => {
    expect(extractTitle("<html><head><title> Hello &amp; \n World </title></head>")).toBe("Hello & World");
    expect(extractTitle("<p>no title</p>")).toBeUndefined();
  });
});

describe("htmlToText", () => {
  it("strips scripts, styles, nav and comments and keeps content", () => {
    const html = `<!doctype html><html><head><title>Page title</title><style>.x{color:red}</style></head>
      <body><!-- hidden comment -->
        <nav><a href="/home">Home</a> SECRETNAV</nav>
        <script type="text/javascript">var SECRETSCRIPT = 1; if (a < b) alert("SECRETSCRIPT");</script>
        <h1>Main heading</h1>
        <p>Hello <b>bold</b> world &amp; friends.</p>
        <a href="/docs/intro">Read the docs</a>
        <ul><li>one</li><li>two</li></ul>
        <script data-x=">">SECRETSCRIPT2</script>
      </body></html>`;
    const { title, text } = htmlToText(html, "https://example.com/page");
    expect(title).toBe("Page title");
    expect(text).toContain("# Main heading");
    expect(text).toContain("Hello bold world & friends.");
    expect(text).toContain("Read the docs (https://example.com/docs/intro)");
    expect(text).toContain("- one");
    expect(text).toContain("- two");
    expect(text).not.toContain("SECRETNAV");
    expect(text).not.toContain("SECRETSCRIPT");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("hidden comment");
  });

  it("drops javascript: and data: links but keeps their text", () => {
    const { text } = htmlToText('<p><a href="javascript:alert(1)">click</a> and <a href="data:text/html,x">data</a></p>');
    expect(text).toBe("click and data");
  });

  it("keeps empty anchors as their URL and drops relative ones without a base", () => {
    expect(htmlToText('<a href="https://example.com/x"></a>').text).toBe("https://example.com/x");
    expect(htmlToText('<a href="/rel">rel</a>').text).toBe("rel");
  });

  it("keeps escaped markup samples as text (regression: entity decoding ate code examples)", () => {
    const { text } = htmlToText("<p>The <code>&lt;head&gt;</code> element contains metadata.</p><p>rest</p>");
    expect(text).toContain("The <head> element contains metadata.");
    expect(text).toContain("rest");

    const jsx = htmlToText("<p>Render <code>&lt;App /&gt;</code> here</p>");
    expect(jsx.text).toContain("Render <App /> here");
  });

  it("keeps escaped text in code blocks while still stripping real script elements", () => {
    const { text } = htmlToText("<p>&lt;script&gt;sample&lt;/script&gt;ok</p><script>REAL_SECRET</script><p>after</p>");
    expect(text).toContain("<script>sample</script>ok");
    expect(text).not.toContain("REAL_SECRET");
    expect(text).toContain("after");
  });

  it("keeps content after a script that contains a comment opener (regression: comment pre-pass)", () => {
    const out = htmlToText('<script>var s="<!--";</script><p>Visible</p>');
    expect(out.text).toContain("Visible");
    expect(out.text).not.toContain("var s");
    const comments = htmlToText("<p>before</p><!-- hidden --><p>after</p>");
    expect(comments.text).not.toContain("hidden");
    expect(comments.text).toContain("before");
    expect(comments.text).toContain("after");
  });

  it("does not let an apostrophe in an unquoted attribute swallow a following script (regression)", () => {
    const out = htmlToText("<p class=it's>Hello</p><script>secretjs()</script>");
    expect(out.text).toContain("Hello");
    expect(out.text).not.toContain("secretjs");
  });

  it("handles unclosed anchors and snippets in linear time (regression: quadratic regex)", () => {
    const started = performance.now();
    const out = htmlToText("<a>x".repeat(40000));
    const ddg = parseDuckDuckGoHtml("<a>x".repeat(40000), 8);
    const elapsed = performance.now() - started;
    expect(out.text).toContain("x");
    expect(ddg).toEqual([]);
    expect(elapsed).toBeLessThan(500);
  });

  it("still converts closed anchors and drops unclosed ones cleanly", () => {
    const out = htmlToText('<a href="https://a.example/x">A</a> <a href="https://b.example/y">unclosed', "https://base.example/");
    expect(out.text).toContain("A (https://a.example/x)");
    expect(out.text).toContain("unclosed");
  });

  it("handles unclosed script tags by dropping the rest", () => {
    const { text } = htmlToText("<p>before</p><script>SECRET_TAIL");
    expect(text).toBe("before");
  });

  it("keeps the body when </head> is omitted (regression: empty page)", () => {
    const withBody = htmlToText("<html><head><title>T</title><meta charset=utf-8><body><p>Article text</p>");
    expect(withBody.title).toBe("T");
    expect(withBody.text).toContain("Article text");

    const implicitBody = htmlToText("<html><head><title>T</title><meta charset=utf-8><h1>Heading</h1><p>Body</p>");
    expect(implicitBody.title).toBe("T");
    expect(implicitBody.text).toContain("# Heading");
    expect(implicitBody.text).toContain("Body");
  });

  it("keeps the article when <nav> is unclosed (regression: empty page)", () => {
    const { text } = htmlToText('<nav><a href="/">Home</a><h1>Title</h1><p>Article body</p>');
    expect(text).toContain("# Title");
    expect(text).toContain("Article body");
    expect(text).not.toContain("Home");

    const withList = htmlToText('<nav><ul><li><a href="/x">Menu</a></li></ul><main><p>Main text</p></main>');
    expect(withList.text).toContain("Main text");
    expect(withList.text).not.toContain("Menu");
  });

  it("property: never returns script, style or nav contents", async () => {
    const marker = fc.stringMatching(/^[A-Za-z0-9 _.;:=(){}!-]{1,40}$/).filter((s) => s.trim().length > 0);
    await fc.assert(
      fc.property(marker, fc.constantFrom("script", "SCRIPT", "style", "nav", "noscript", "svg"), fc.constantFrom("", ' type="text/javascript"', " data-x='>'" ), (text, tag, attrs) => {
        const token = `ZZBEGINZZ${text.trim()}ZZENDZZ`;
        const html = `<p>before</p><${tag}${attrs}>${token}</${tag}><p>after</p>`;
        const out = htmlToText(html).text;
        expect(out).toContain("before");
        expect(out).toContain("after");
        expect(out).not.toContain(token);
      }),
      { numRuns: 300 },
    );
  });

  it("property: arbitrary markup without entities never throws and never leaves a real script tag", async () => {
    await fc.assert(
      fc.property(fc.string().filter((s) => !s.includes("&")), (html) => {
        const out = htmlToText(html).text;
        expect(out).not.toMatch(/<script\b/i);
        expect(out).not.toMatch(/<style\b/i);
      }),
      { numRuns: 300 },
    );
  });
});

describe("backend requests", () => {
  it("builds SearXNG JSON URLs from a base or a /search URL", () => {
    const a = buildSearxngRequest("http://searx.local", "pi agent");
    expect(a.url).toBe("http://searx.local/search?q=pi+agent&format=json");
    const b = buildSearxngRequest("http://searx.local/searx/", "x");
    expect(b.url).toBe("http://searx.local/searx/search?q=x&format=json");
    const c = buildSearxngRequest("http://searx.local/search", "x");
    expect(c.url).toBe("http://searx.local/search?q=x&format=json");
    expect(a.init.method).toBe("GET");
  });

  it("refuses a non-http SearXNG URL", () => {
    expect(() => buildSearxngRequest("file:///etc/passwd", "x")).toThrow(/PI_SEARXNG_URL/);
  });

  it("builds Brave requests with the key only in its own header and no redirects", () => {
    const req = buildBraveRequest("brave-key", "hello world", 5);
    expect(req.url).toBe(
      "https://api.search.brave.com/res/v1/web/search?q=hello+world&count=5&extra_snippets=true&text_decorations=false&safesearch=moderate",
    );
    expect(req.init.redirect).toBe("error");
    expect((req.init.headers as Record<string, string>)["x-subscription-token"]).toBe("brave-key");
    expect(req.url).not.toContain("brave-key");
  });

  it("builds Tavily requests with Bearer auth and no redirects", () => {
    const req = buildTavilyRequest("tavily-key", "q", 3);
    expect(req.url).toBe("https://api.tavily.com/search");
    expect(req.init.method).toBe("POST");
    expect(req.init.redirect).toBe("error");
    expect((req.init.headers as Record<string, string>).authorization).toBe("Bearer tavily-key");
    expect(JSON.parse(req.init.body as string)).toEqual({
      query: "q",
      max_results: 3,
      search_depth: "basic",
      include_answer: "advanced",
      include_raw_content: false,
    });
    expect(String(req.init.body)).not.toContain("tavily-key");
  });

  it("builds the keyless DuckDuckGo HTML request", () => {
    const req = buildDuckDuckGoRequest("a b");
    expect(req.url).toBe("https://html.duckduckgo.com/html/");
    expect(req.init.method).toBe("POST");
    expect(req.init.body).toBe("q=a+b&kl=us-en&b=");
    expect(Object.keys(req.init.headers as Record<string, string>)).not.toContain("authorization");
  });
});

describe("response parsing", () => {
  it("parses SearXNG results", () => {
    const data = {
      results: [
        { title: "One", url: "https://example.com/1", content: "snippet one" },
        { title: "Bad", url: "javascript:alert(1)", content: "nope" },
        { title: "Two", url: "https://example.com/2", content: "  snippet\n two  " },
        { title: "Three", url: "https://example.com/3", content: "snippet three" },
      ],
    };
    expect(parseSearxngResponse(data, 2)).toEqual([
      { title: "One", url: "https://example.com/1", snippet: "snippet one" },
      { title: "Two", url: "https://example.com/2", snippet: "snippet two" },
    ]);
    expect(parseSearxngResponse({}, 5)).toEqual([]);
    expect(parseSearxngResponse(null, 5)).toEqual([]);
  });

  it("parses Brave results", () => {
    const data = { web: { results: [{ title: "B", url: "https://b.example/x", description: "brave snippet" }] } };
    expect(parseBraveResponse(data, 8)).toEqual([{ title: "B", url: "https://b.example/x", snippet: "brave snippet" }]);
    expect(parseBraveResponse({ web: {} }, 8)).toEqual([]);
    expect(parseBraveResponse({}, 8)).toEqual([]);
  });

  it("parses Tavily results", () => {
    const data = { results: [{ title: "T", url: "https://t.example/", content: "tavily content" }] };
    expect(parseTavilyResponse(data, 8)).toEqual([{ title: "T", url: "https://t.example/", snippet: "tavily content" }]);
    expect(parseTavilyResponse({ results: "no" }, 8)).toEqual([]);
  });

  it("parses recorded DuckDuckGo HTML, unwrapping redirect links", () => {
    const html = `
      <div class="results">
        <div class="result results_links">
          <h2 class="result__title">
            <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1%26b%3D2&amp;rut=abc">Example <b>Docs</b></a>
          </h2>
          <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">The &quot;best&quot; page &amp; more</a>
        </div>
        <div class="result results_links">
          <h2 class="result__title"><a class="result__a" href="javascript:alert(1)">Evil</a></h2>
          <a class="result__snippet" href="#">bad</a>
        </div>
        <div class="result results_links">
          <h2 class="result__title"><a class="result__a" href="https://second.example/page">Second</a></h2>
          <div class="result__snippet">Second snippet</div>
        </div>
      </div>`;
    const results = parseDuckDuckGoHtml(html, 8);
    expect(results).toEqual([
      { title: "Example Docs", url: "https://example.com/docs?a=1&b=2", snippet: 'The "best" page & more' },
      { title: "Second", url: "https://second.example/page", snippet: "Second snippet" },
    ]);
    expect(parseDuckDuckGoHtml(html, 1)).toHaveLength(1);
    expect(parseDuckDuckGoHtml("<html>no results</html>", 8)).toEqual([]);
  });

  it("resolves DuckDuckGo redirect and plain links", () => {
    expect(resolveDuckDuckGoUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2Fx")).toBe("https://a.example/x");
    expect(resolveDuckDuckGoUrl("https://a.example/y")).toBe("https://a.example/y");
    expect(resolveDuckDuckGoUrl("//a.example/z")).toBe("https://a.example/z");
    expect(resolveDuckDuckGoUrl("javascript:alert(1)")).toBeUndefined();
    expect(resolveDuckDuckGoUrl("/relative")).toBeUndefined();
  });
});

describe("searchWeb", () => {
  const backends = [
    { name: "brave" as const, apiKey: "secret-brave" },
    { name: "duckduckgo" as const },
  ];

  it("answers with the first backend that works and records no failure", async () => {
    const fetchImpl = (async (url: string) => {
      expect(url).toContain("api.search.brave.com");
      return json({ web: { results: [{ title: "A", url: "https://a.example", description: "d" }] } });
    }) as unknown as typeof fetch;
    const out = await searchWeb("hello", { backends, fetchImpl, count: 3 });
    expect(out.backend).toBe("brave");
    expect(out.results).toHaveLength(1);
    expect(out.failures).toEqual([]);
  });

  it("falls back to the next backend on error and says which one answered", async () => {
    const fetchImpl = (async (url: string) => {
      if (url.includes("api.search.brave.com")) return new Response("down", { status: 503 });
      return new Response(
        `<a class="result__a" href="https://ddg.example/x">DDG result</a><a class="result__snippet" href="#">from html</a>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as unknown as typeof fetch;
    const out = await searchWeb("hello", { backends, fetchImpl });
    expect(out.backend).toBe("duckduckgo");
    expect(out.results[0]).toEqual({ title: "DDG result", url: "https://ddg.example/x", snippet: "from html" });
    expect(out.failures).toEqual([{ backend: "brave", error: "HTTP 503" }]);
    expect(formatSearchOutcome("hello", out)).toContain("answered by duckduckgo");
    expect(formatSearchOutcome("hello", out)).toContain("brave failed");
    expect(formatSearchOutcome("hello", out)).toContain(UNTRUSTED_NOTE);
  });

  it("treats an empty result list as a failure and continues", async () => {
    const fetchImpl = (async (url: string) => {
      if (url.includes("api.search.brave.com")) return json({ web: { results: [] } });
      return new Response('<a class="result__a" href="https://ok.example">ok</a>', { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const out = await searchWeb("q", { backends, fetchImpl });
    expect(out.backend).toBe("duckduckgo");
    expect(out.failures).toEqual([{ backend: "brave", error: "no results" }]);
  });

  it("never leaks keys in failure messages", async () => {
    const fetchImpl = (async (url: string) => {
      if (url.includes("api.search.brave.com")) throw new Error("request failed with secret-brave in it");
      return new Response('<a class="result__a" href="https://ok.example">ok</a>', { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const out = await searchWeb("q", { backends, fetchImpl });
    expect(out.failures[0].error).not.toContain("secret-brave");
    expect(out.failures[0].error).toContain("[redacted]");
    const onlyBrave = [{ name: "brave" as const, apiKey: "secret-brave" }];
    const failing = (async () => {
      throw new Error("request failed with secret-brave in it");
    }) as unknown as typeof fetch;
    let err: Error | undefined;
    try {
      await searchWeb("q", { backends: onlyBrave, fetchImpl: failing });
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toContain("all search backends failed");
    expect(err?.message).toContain("[redacted]");
    expect(err?.message).not.toContain("secret-brave");
  });

  it("rejects an empty query", async () => {
    await expect(searchWeb("   ", { backends, fetchImpl: (() => Promise.reject(new Error("no"))) as unknown as typeof fetch })).rejects.toThrow(/empty/);
  });

  it("handles invalid JSON from a JSON backend by falling back", async () => {
    const fetchImpl = (async (url: string) => {
      if (url.includes("api.search.brave.com")) return new Response("not json", { headers: { "content-type": "application/json" } });
      return new Response('<a class="result__a" href="https://ok.example">ok</a>', { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const out = await searchWeb("q", { backends, fetchImpl });
    expect(out.failures).toEqual([{ backend: "brave", error: "invalid JSON response" }]);
    expect(out.backend).toBe("duckduckgo");
  });
});

describe("fetchPage", () => {
  const publicLookup = async () => ["93.184.216.34"];
  const html = `<!doctype html><html><head><title>Doc</title><style>p{}</style></head><body><nav>menu</nav><h1>Heading</h1><p>Text <a href="/more">more</a></p><script>SECRET</script></body></html>`;

  it("returns HTML as readable text with title and final URL", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }) as unknown as typeof fetch;
    const page = await fetchPage("https://example.com/doc", { lookup: publicLookup, fetchImpl });
    expect(page).toMatchObject({ finalUrl: "https://example.com/doc", status: 200, kind: "html", title: "Doc", truncated: false });
    expect(page.text).toContain("# Heading");
    expect(page.text).toContain("Text more (https://example.com/more)");
    expect(page.text).not.toContain("SECRET");
    expect(page.text).not.toContain("menu");
    expect((calls[0].init.headers as Record<string, string>).authorization).toBeUndefined();
    expect(calls[0].init.redirect).toBe("manual");
    const formatted = formatFetchOutcome(page);
    expect(formatted).toContain("Title: Doc");
    expect(formatted).toContain("Final URL: https://example.com/doc");
    expect(formatted).toContain(UNTRUSTED_NOTE);
  });

  it("returns JSON and plain text as-is, truncated to max_chars", async () => {
    const fetchJson = (async () => new Response('{"a":1,"b":"keep"}', { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const p1 = await fetchPage("https://api.example/x", { lookup: publicLookup, fetchImpl: fetchJson, maxChars: 7 });
    expect(p1.kind).toBe("json");
    expect(p1.text).toBe('{"a":1,');
    expect(p1.truncated).toBe(true);

    const fetchText = (async () => new Response("line1\n\nline2   spaces", { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    const p2 = await fetchPage("https://example.com/x.txt", { lookup: publicLookup, fetchImpl: fetchText });
    expect(p2.kind).toBe("text");
    expect(p2.text).toBe("line1\n\nline2   spaces");
    expect(p2.truncated).toBe(false);
  });

  it("follows up to 5 redirects and refuses the 6th", async () => {
    const chain = (final: number) =>
      (async (url: string) => {
        const n = Number(url.split("/").pop());
        if (n < final) return new Response(null, { status: 302, headers: { location: `/${n + 1}` } });
        return new Response("done", { headers: { "content-type": "text/plain" } });
      }) as unknown as typeof fetch;

    const ok = await fetchPage("https://example.com/0", { lookup: publicLookup, fetchImpl: chain(5) });
    expect(ok.finalUrl).toBe("https://example.com/5");
    expect(ok.text).toBe("done");

    await expect(fetchPage("https://example.com/0", { lookup: publicLookup, fetchImpl: chain(6) })).rejects.toThrow(/too many redirects/);
  });

  it("refuses redirects to non-http schemes", async () => {
    const fetchImpl = (async () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } })) as unknown as typeof fetch;
    await expect(fetchPage("https://example.com/", { lookup: publicLookup, fetchImpl })).rejects.toThrow(/scheme/);
    const js = (async () => new Response(null, { status: 302, headers: { location: "javascript:alert(1)" } })) as unknown as typeof fetch;
    await expect(fetchPage("https://example.com/", { lookup: publicLookup, fetchImpl: js })).rejects.toThrow(/scheme/);
  });

  it("stops reading after maxBytes", async () => {
    const big = "x".repeat(100);
    const fetchImpl = (async () => new Response(big, { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    const page = await fetchPage("https://example.com/big", { lookup: publicLookup, fetchImpl, maxBytes: 10 });
    expect(page.text).toBe("x".repeat(10));
    expect(page.truncated).toBe(true);
  });

  it("stops reading a stream after maxBytes without buffering the rest", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls > 5) controller.close();
        else controller.enqueue(new TextEncoder().encode("abcdefghij"));
      },
    });
    const fetchImpl = (async () => new Response(stream, { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    const page = await fetchPage("https://example.com/stream", { lookup: publicLookup, fetchImpl, maxBytes: 15 });
    expect(page.text).toBe("abcdefghijabcde");
    expect(page.truncated).toBe(true);
    expect(pulls).toBeLessThan(5);
  });

  it("rejects non-http URLs, HTTP errors and unsupported content types", async () => {
    const fetchImpl = (async () => new Response("x", { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    await expect(fetchPage("file:///etc/passwd", { fetchImpl })).rejects.toThrow(/scheme/);
    await expect(fetchPage("javascript:alert(1)", { fetchImpl })).rejects.toThrow(/scheme/);
    await expect(fetchPage("data:text/html,x", { fetchImpl })).rejects.toThrow(/scheme/);

    const notFound = (async () => new Response("nope", { status: 404, statusText: "Not Found" })) as unknown as typeof fetch;
    await expect(fetchPage("https://example.com/", { lookup: publicLookup, fetchImpl: notFound })).rejects.toThrow("HTTP 404 Not Found");

    const pdf = (async () => new Response("%PDF", { headers: { "content-type": "application/pdf" } })) as unknown as typeof fetch;
    await expect(fetchPage("https://example.com/a.pdf", { lookup: publicLookup, fetchImpl: pdf })).rejects.toThrow(/unsupported content type/);
  });

  it("refuses redirects to loopback or private addresses (regression: SSRF)", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url === "https://93.184.216.34/") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/admin" } });
      return new Response("SECRET ADMIN", { headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch;
    await expect(fetchPage("https://93.184.216.34/", { lookup: publicLookup, fetchImpl })).rejects.toThrow(/private|blocked/i);
    expect(calls).toEqual(["https://93.184.216.34/"]);
  });

  it.each([
    "http://127.0.0.1/",
    "http://127.1/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/",
    "http://172.16.5.4/",
    "http://192.168.1.1/",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
  ])("refuses private address %s without fetching", async (url) => {
    const fetchMock = vi.fn();
    await expect(fetchPage(url, { lookup: publicLookup, fetchImpl: fetchMock as unknown as typeof fetch })).rejects.toThrow(/private|blocked/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves hostnames and refuses when any answer is private", async () => {
    const fetchMock = vi.fn();
    const lookup = async () => ["93.184.216.34", "10.0.0.7"];
    await expect(fetchPage("https://internal.example/", { fetchImpl: fetchMock as unknown as typeof fetch, lookup })).rejects.toThrow(/private|blocked/i);
    expect(fetchMock).not.toHaveBeenCalled();

    const ok = (async () => new Response("ok", { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    const page = await fetchPage("https://public.example/", { fetchImpl: ok, lookup: async () => ["93.184.216.34"] });
    expect(page.text).toBe("ok");
  });

  it("pins connections to the checked address so a hostname cannot rebind to loopback (regression: DNS rebinding)", async () => {
    let connections = 0;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("SECRET ADMIN");
    });
    server.on("connection", () => {
      connections++;
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as { port: number };
    try {
      let calls = 0;
      const lookup = async () => {
        calls++;
        return calls === 1 ? ["2001:db8::1"] : ["127.0.0.1"];
      };
      let pageText: string | undefined;
      try {
        const page = await fetchPage(`http://localhost:${port}/`, { lookup, timeoutMs: 500 });
        pageText = page.text;
      } catch {
        // Expected: the connection is pinned to the checked address, which does not listen here.
      }
      expect(connections).toBe(0);
      expect(pageText).toBeUndefined();
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  it("allows private addresses only with explicit opt-in", async () => {
    const fetchImpl = (async () => new Response("local ok", { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    const page = await fetchPage("http://127.0.0.1:8080/health", { fetchImpl, allowPrivate: true });
    expect(page.text).toBe("local ok");
  });

  it("sniffs HTML when no content type is sent", async () => {
    const fetchImpl = (async () => new Response(new TextEncoder().encode("<html><body><p>hi</p></body></html>"))) as unknown as typeof fetch;
    const page = await fetchPage("https://example.com/", { lookup: publicLookup, fetchImpl });
    expect(page.kind).toBe("html");
    expect(page.text).toBe("hi");
  });
});


describe("structured query (from omp)", () => {
  it("parses directives, phrases, exclusions and OR groups", () => {
    const q = parseSearchQuery('site:arxiv.org "neural net" -survey filetype:pdf after:2024-01-01 inurl:abs lang:en rust OR go');
    expect(q.sites).toEqual(["arxiv.org"]);
    expect(q.filetypes).toEqual(["pdf"]);
    expect(q.after).toBe("2024-01-01");
    expect(q.inUrl).toEqual(["abs"]);
    expect(q.lang).toBe("en");
    expect(q.hasConstraints).toBe(true);
    expect(q.terms.some((t) => t.phrase && t.text === "neural net")).toBe(true);
    expect(q.terms.some((t) => t.negated && t.text === "survey")).toBe(true);
    expect(q.terms.filter((t) => t.group !== undefined)).toHaveLength(2);
    expect(formatQuery(q, GOOGLE_QUERY_SYNTAX)).toContain('site:arxiv.org');
    expect(formatQuery(q, GOOGLE_QUERY_SYNTAX)).toContain('after:2024-01-01');
    expect(formatQuery(q, { phrases: true, negation: true })).not.toContain("site:");
  });

  it("demotes scraper-hostile operators (path site:, inurl:) to plain terms", () => {
    const formatted = formatScraperQuery("inurl:abs rust site:github.com/golang");
    expect(formatted).not.toContain("inurl:");
    expect(formatted).not.toContain("site:github.com/golang");
    expect(formatted).toContain("abs");
    expect(formatted).toContain("rust");
    // Negated forms stay untouched so exclusions are never inverted.
    expect(formatScraperQuery("rust -site:spam.example")).toContain("-site:spam.example");
  });

  it("enforces scope constraints and relaxes others with a note", () => {
    const sources = [
      { title: "Keep", url: "https://docs.example/a", snippet: "pdf", publishedDate: "2020-01-01" },
      { title: "Drop", url: "https://other.example/b", snippet: "pdf", publishedDate: "2020-01-01" },
    ];
    const scoped = parseSearchQuery("site:docs.example");
    expect(applyQueryConstraints(sources, scoped).sources.map((s) => s.title)).toEqual(["Keep"]);
    expect(scopeConstraints(scoped)?.matches(sources[0])).toBe(true);
    const relaxed = parseSearchQuery("site:docs.example filetype:pdf after:2999-01-01");
    const result = applyQueryConstraints(sources, relaxed);
    expect(result.sources.map((s) => s.title)).toEqual(["Keep"]);
    expect(result.dropped.join(" ")).toContain("filetype:pdf");
    expect(result.dropped.join(" ")).toContain("after:2999-01-01");
  });

  it("property: arbitrary input never throws and yields a non-empty query", async () => {
    await fc.assert(
      fc.property(fc.string(), (raw) => {
        const parsed = parseSearchQuery(raw);
        expect(parsed.raw).toBe(raw);
        if (raw.trim()) expect(formatQuery(parsed).length).toBeGreaterThan(0);
        expect(() => formatScraperQuery(raw)).not.toThrow();
      }),
      { numRuns: 300 },
    );
  });

  it("property: parsed site values are bare lowercased hosts or paths", async () => {
    await fc.assert(
      fc.property(fc.domain(), fc.string({ maxLength: 12 }), (domain, rest) => {
        const q = parseSearchQuery(`site:${domain} ${rest}`);
        for (const site of q.sites) {
          expect(site).toBe(site.toLowerCase());
          expect(site).not.toContain("://");
          expect(site.startsWith(".")).toBe(false);
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("backend edge cases (from omp)", () => {
  it("rewrites SearXNG directives, strips external bangs and maps lang/recency", () => {
    const parsed = parseSearchQuery("!!g site:docs.rs rust lang:en");
    const req = buildSearxngRequest("http://searx.local", "!!g site:docs.rs rust lang:en", { parsed, recency: "week" });
    const url = new URL(req.url);
    expect(url.searchParams.get("q")).toBe("rust site:docs.rs");
    expect(url.searchParams.get("language")).toBe("en");
    expect(url.searchParams.get("time_range")).toBe("week");
  });

  it("maps Brave dates onto freshness and sanitizes titles and snippets", () => {
    const parsed = parseSearchQuery("release news after:2024-01-01 before:2024-02-01");
    const req = buildBraveRequest("key", "", 4, { parsed });
    const url = new URL(req.url);
    expect(url.searchParams.get("freshness")).toBe("2024-01-01to2024-02-01");
    expect(url.searchParams.get("q")).not.toContain("after:");
    expect(() => buildBraveRequest("key", "a".repeat(501), 4)).toThrow(/500/);

    const results = parseBraveResponse(
      {
        web: {
          results: [
            { title: "<b>Bold</b> title", url: "https://b.example/x", description: "<strong>desc</strong>", extra_snippets: ["more"] },
          ],
        },
      },
      8,
    );
    expect(results[0].title).toBe("Bold title");
    expect(results[0].snippet).toBe("desc more");
  });

  it("maps Tavily site/date directives to API params and omits them on retry without time", () => {
    const raw = "rust site:docs.rs -site:spam.example after:2024-01-01";
    const req = buildTavilyRequest("key", raw, 5, { parsed: parseSearchQuery(raw) });
    const body = JSON.parse(req.init.body as string);
    expect(body.query).toBe("rust");
    expect(body.include_domains).toEqual(["docs.rs"]);
    expect(body.exclude_domains).toEqual(["spam.example"]);
    expect(body.start_date).toBe("2024-01-01");
  });

  it("retries Tavily once without the time filter when it zeroes results", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (bodies.length === 1) return json({ results: [] });
      return json({ results: [{ title: "Fresh", url: "https://fresh.example/", content: "ok" }], answer: "Answer" });
    }) as unknown as typeof fetch;
    const out = await searchWeb("rust", {
      backends: [{ name: "tavily", apiKey: "k" }],
      recency: "day",
      fetchImpl,
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[0].time_range).toBe("day");
    expect(bodies[1].time_range).toBeUndefined();
    expect(out.results[0].url).toBe("https://fresh.example/");
    expect(out.answer).toBe("Answer");
  });

  it("reports SearXNG unresponsive engines as an error so the next backend runs", async () => {
    const fetchImpl = (async () =>
      json({ results: [], unresponsive_engines: [["google", "timeout"]] })) as unknown as typeof fetch;
    await expect(
      searchWeb("q", { backends: [{ name: "searxng", url: "http://searx.local" }], fetchImpl }),
    ).rejects.toThrow(/upstream engines failed: google: timeout/);
  });

  it("classifies auth and quota HTTP errors", async () => {
    const fetch401 = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    await expect(
      searchWeb("q", { backends: [{ name: "brave", apiKey: "k" }], fetchImpl: fetch401 }),
    ).rejects.toThrow(/brave: 401 unauthorized/);
    const fetch429 = (async () => new Response("quota exceeded", { status: 429 })) as unknown as typeof fetch;
    await expect(
      searchWeb("q", { backends: [{ name: "brave", apiKey: "k" }], fetchImpl: fetch429 }),
    ).rejects.toThrow(/brave: credits exhausted/);
  });

  it("follows DuckDuckGo continuation forms and drops ad redirects", async () => {
    const calls: RequestInit[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls.push(init);
      if (calls.length === 1) {
        return new Response(
          `<div class="result"><a class="result__a" href="https://a.example/1">A</a><a class="result__snippet">sa</a></div>
           <a class="result__a" href="//duckduckgo.com/y.js?ad=1">Ad</a>
           <form action="/html/"><input type="hidden" name="s" value="30"><input type="hidden" name="vqd" value="abc"></form>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      return new Response(
        `<div class="result"><a class="result__a" href="https://b.example/2">B</a></div>`,
        { headers: { "content-type": "text/html" } },
      );
    }) as unknown as typeof fetch;
    const out = await searchWeb("q", { backends: [{ name: "duckduckgo" }], count: 2, fetchImpl });
    expect(calls).toHaveLength(2);
    expect(String(calls[1].body)).toContain("vqd=abc");
    expect(out.results.map((r) => r.url)).toEqual(["https://a.example/1", "https://b.example/2"]);
  });

  it("reports the DuckDuckGo bot challenge", async () => {
    const fetchImpl = (async () =>
      new Response('<div id="anomaly-modal">challenge</div>', { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    await expect(
      searchWeb("q", { backends: [{ name: "duckduckgo" }], fetchImpl }),
    ).rejects.toThrow(/bot-detection challenge/);
  });

  it("filters search results by site: scope and notes relaxed constraints", async () => {
    const fetchImpl = (async () =>
      json({
        results: [
          { title: "In", url: "https://docs.example/a", content: "x" },
          { title: "Out", url: "https://other.example/b", content: "y" },
        ],
      })) as unknown as typeof fetch;
    const out = await searchWeb("rust site:docs.example", {
      backends: [{ name: "searxng", url: "http://searx.local" }],
      fetchImpl,
    });
    expect(out.results.map((r) => r.title)).toEqual(["In"]);

    const empty = parseSearchQuery("site:docs.example");
    const narrow = parseSearchQuery("site:docs.example after:2999-01-01");
    expect(empty.sites).toEqual(["docs.example"]);
    const relaxed = applyQueryConstraints(
      [{ title: "In", url: "https://docs.example/a", snippet: "", publishedDate: "2020-01-01" }],
      narrow,
    );
    expect(relaxed.dropped.join(" ")).toContain("after:2999-01-01");
  });

  it("maps locales to DuckDuckGo kl codes", () => {
    expect(localeToKl("en-GB")).toBe("uk-en");
    expect(localeToKl("ja-jp")).toBe("jp-jp");
    expect(localeToKl("en-us")).toBe("us-en");
    expect(localeToKl("xx")).toBeUndefined();
  });
});

describe("fetch body decoding (from omp)", () => {
  it("sniffs <meta charset> in HTML when the header has none", async () => {
    const bytes = Buffer.from('<html><head><meta charset="iso-8859-1"></head><body><p>caf\xe9</p></body></html>', "latin1");
    const fetchImpl = (async () => new Response(bytes, { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const page = await fetchPage("https://example.com/", { lookup: async () => ["93.184.216.34"], fetchImpl });
    expect(page.text).toContain("café");
  });
});

describe("web extension wiring", () => {
  function fakePi() {
    const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: unknown }> }>();
    const pi = { registerTool: (def: { name: string }) => tools.set(def.name, def as never) } as never;
    web(pi);
    return tools;
  }

  it("registers web_search and web_fetch", () => {
    const tools = fakePi();
    expect([...tools.keys()].sort()).toEqual(["web_fetch", "web_search"]);
  });

  it("web_search runs the configured backend and marks output untrusted", async () => {
    process.env.PI_SEARXNG_URL = "http://searx.local";
    process.env.BRAVE_API_KEY = "";
    process.env.TAVILY_API_KEY = "";
    const fetchMock = vi.fn(async () => json({ results: [{ title: "Result", url: "https://example.com/r", content: "snippet" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const tools = fakePi();
    const out = await tools.get("web_search")!.execute("id", { query: "pi", count: 5 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe("http://searx.local/search?q=pi&format=json");
    expect(out.content[0].text).toContain(UNTRUSTED_NOTE);
    expect(out.content[0].text).toContain("answered by searxng");
    expect(out.content[0].text).toContain("https://example.com/r");
    expect(out.details).toMatchObject({ backend: "searxng", results: [{ title: "Result", url: "https://example.com/r" }] });
  });

  it("web_search rejects an empty query without touching the network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const tools = fakePi();
    await expect(tools.get("web_search")!.execute("id", { query: "  " })).rejects.toThrow(/empty/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("web_fetch returns readable text and marks output untrusted", async () => {
    process.env.PI_CRSTIAN_WEB = join(mkdtempSync(join(tmpdir(), "pi-web-ext-")), "web.yml");
    process.env.PI_CRSTIAN_WEB_ALLOW_PRIVATE = "1";
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Hi</title></head><body><p>Body text</p></body></html>");
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}/`;
    try {
      const tools = fakePi();
      const out = await tools.get("web_fetch")!.execute("id", { url, max_chars: 100 });
      expect(out.content[0].text).toContain(UNTRUSTED_NOTE);
      expect(out.content[0].text).toContain("Title: Hi");
      expect(out.content[0].text).toContain("Body text");
      expect(out.details).toMatchObject({ finalUrl: url, kind: "html", title: "Hi", truncated: false });
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  it("web_fetch refuses non-http URLs without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const tools = fakePi();
    await expect(tools.get("web_fetch")!.execute("id", { url: "file:///etc/passwd" })).rejects.toThrow(/scheme/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("web_fetch blocks loopback by default and allows it with PI_CRSTIAN_WEB_ALLOW_PRIVATE=1 (regression: SSRF)", async () => {
    process.env.PI_CRSTIAN_WEB = join(mkdtempSync(join(tmpdir(), "pi-web-ext-")), "web.yml");
    delete process.env.PI_CRSTIAN_WEB_ALLOW_PRIVATE;
    let connections = 0;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("SECRET ADMIN");
    });
    server.on("connection", () => {
      connections++;
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}/admin`;
    try {
      const tools = fakePi();
      await expect(tools.get("web_fetch")!.execute("id", { url })).rejects.toThrow(/private|blocked/i);
      expect(connections).toBe(0);

      process.env.PI_CRSTIAN_WEB_ALLOW_PRIVATE = "1";
      const out = await tools.get("web_fetch")!.execute("id", { url });
      expect(out.content[0].text).toContain("SECRET ADMIN");
      expect(connections).toBe(1);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  it("web_fetch honors allowPrivate from web.yml", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-web-ext-"));
    const file = join(dir, "web.yml");
    writeFileSync(file, "allow_private: true\n");
    process.env.PI_CRSTIAN_WEB = file;
    delete process.env.PI_CRSTIAN_WEB_ALLOW_PRIVATE;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("local ok");
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as { port: number };
    try {
      const tools = fakePi();
      const out = await tools.get("web_fetch")!.execute("id", { url: `http://127.0.0.1:${port}/health` });
      expect(out.content[0].text).toContain("local ok");
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });
});
