import { describe, expect, test } from "bun:test";
import { archiveFolder } from "../src/archive/archive.ts";
import { maxCrawlPages } from "../src/core/limits.ts";
import {
	markdownLinkHrefs,
	replaceMarkdownLinks,
} from "../src/core/markdown.ts";
import { normalizeUrl } from "../src/core/url.ts";
import { blockedAccessError } from "../src/extract/app-shell.ts";
import { markdownTextLinks } from "../src/extract/links.ts";
import { validatePublicHttpUrl } from "../src/security/url.ts";
import {
	publicUrl,
	resolveCrawlSettings,
	resolveSettings,
} from "../src/settings.ts";
import { pageBasePath } from "../src/write/paths.ts";

describe("public URL syntax", () => {
	test.each([
		["file:///etc/passwd", "http"],
		["ftp://example.com/file", "http"],
		["data:text/plain,x", "http"],
		["http://localhost", "localhost"],
		["http://localhost.", "localhost"],
		["http://api.localhost", "localhost"],
		["http://api.localhost.", "localhost"],
		["https://intranet", "single-label"],
		["https://printer", "single-label"],
		["https://user:secret@example.com/docs", "credentials"],
	])("rejects invalid public URL: %s", (url, error) =>
		expect(validatePublicHttpUrl(url)).toContain(error),
	);

	test("refuses a URL that carries a credential in its query", () => {
		for (const name of [
			"token",
			"X-Amz-Signature",
			"client_secret",
			"X-Goog-Signature",
		]) {
			const url = `https://example.com/docs?${name}=s3cr3t-value`;
			expect(validatePublicHttpUrl(url)).toBe(
				"credential-like query parameters are not allowed",
			);
			expect(() => publicUrl(url)).toThrow(
				"Unsafe URL: credential-like query parameters are not allowed",
			);
			// Discovery never follows a credential-bearing link either.
			expect(normalizeUrl(url)).toBeUndefined();
		}
		expect(
			validatePublicHttpUrl("https://example.com/docs?page=2"),
		).toBeUndefined();
	});

	test("accepts a normal public URL", () => {
		expect(
			validatePublicHttpUrl("https://docs.example.com/guide"),
		).toBeUndefined();
	});

	test("rejects URLs too large for the persisted corpus contract", () => {
		expect(
			validatePublicHttpUrl(
				`https://docs.example.com/?q=${"x".repeat(16_384)}`,
			),
		).toBe("URL is too long");
	});
});

test("bounds user-controlled header values", () => {
	for (const userAgent of ["x".repeat(1025), "line one\nline two", ""]) {
		expect(() => resolveSettings({ userAgent })).toThrow("--user-agent");
	}
});

test("keeps query values out of generated folder and file names", () => {
	const url = "https://docs.example.com/guide?locale=en-US&view=reference";
	for (const path of [pageBasePath(url, "/"), archiveFolder(url, "/guide")]) {
		expect(path).not.toContain("en-US");
		expect(path).not.toContain("reference");
		expect(path).not.toContain("?");
	}
});

test("parses balanced and escaped Markdown destinations", () => {
	const markdown =
		'[nested](https://docs.example.com/a_(b(c))/d "A (title)") [escaped](guide\\(draft\\).md) ![image](img_(dark).png) \\![link](literal_(bang))';
	expect(markdownLinkHrefs(markdown)).toEqual([
		"https://docs.example.com/a_(b(c))/d",
		"guide(draft).md",
		"literal_(bang)",
	]);
	expect(
		replaceMarkdownLinks(
			markdown,
			({ text, href, suffix }) => `[${text}](${href}${suffix})`,
		),
	).toBe(
		'[nested](https://docs.example.com/a_(b(c))/d "A (title)") [escaped](guide(draft).md) ![image](img_(dark).png) \\![link](literal_(bang))',
	);
});

test("leaves links inside indented fences untouched", () => {
	const markdown = "   ```md\n[inside](inside.md)\n  ```\n[after](after.md)";
	expect(
		replaceMarkdownLinks(
			markdown,
			({ text, href }) => `[${text}](https://docs.example.com/${href})`,
		),
	).toBe(
		"   ```md\n[inside](inside.md)\n  ```\n[after](https://docs.example.com/after.md)",
	);
});

test("bounds Markdown discovery before materializing every link", () => {
	const markdown = Array.from(
		{ length: 1_000 },
		(_, index) => `[${index}](/docs/${index})`,
	).join(" ");
	expect(markdownLinkHrefs(markdown, 3)).toEqual([
		"/docs/0",
		"/docs/1",
		"/docs/2",
	]);
	expect(
		markdownTextLinks(markdown, "https://docs.example.com/docs/", 3),
	).toHaveLength(3);
});

test("distinguishes authentication documentation from access gates", () => {
	const guide = `# Authentication setup\n\n${"Configure the session middleware before protected routes. ".repeat(12)}Please sign in to continue is the default message.`;
	const password = '<form><input type="password"></form>';
	const cases = [
		[guide, "Authentication setup"],
		[
			"Use the message Please sign in to continue in your application.",
			"Authentication copy",
		],
		["Please sign in to continue", "Sign in", password],
		[
			`Please sign in to continue\n\n${"Legal account terms apply to this service. ".repeat(60)}`,
			"Sign in",
			password,
		],
		["# Welcome\n\nPlease sign in to continue.", "Welcome", ""],
		[
			"# Session guide\n\nSessions expire after the configured duration.",
			"Session guide",
		],
	] as const;
	for (const [markdown, title, html] of cases) {
		expect(blockedAccessError(markdown, title, html)).toBe(
			html === undefined ? undefined : "blocked by access gate",
		);
	}
	expect(
		blockedAccessError(
			`${"Explain how protected routes, session middleware, and authentication callbacks work. ".repeat(20)}Please sign in to continue is example interface copy.`,
			"Authentication API reference",
			password,
		),
	).toBeUndefined();
	expect(
		blockedAccessError(
			"![](https://example.com/anubis/pensive.webp)\n\nLoading...\n\nPlease wait while we ensure the security of your connection.",
			"Ordinary page title",
		),
	).toBe("blocked by client challenge");
	expect(
		blockedAccessError(
			"This guide explains how to ensure the security of your connection.",
			"Security guide",
		),
	).toBeUndefined();
});

test.each([
	["zero", 0],
	["above maximum", maxCrawlPages + 1],
	["NaN", Number.NaN],
	["infinite", Number.POSITIVE_INFINITY],
	["fractional", 1.5],
])("rejects %s crawl limit", (_, max) =>
	expect(() =>
		resolveCrawlSettings("https://docs.example.com", { max }),
	).toThrow("max"),
);

test.each([
	["concurrency", { concurrency: 0 }],
	["timeout", { timeoutMs: 0 }],
	["maxBytes", { maxBytes: -1 }],
	["render", { render: "sometimes" as "auto" }],
	// A mode is named, never a boolean whose meaning a reader must guess.
	["render", { render: true as unknown as "auto" }],
])("rejects an invalid %s setting", (name, options) =>
	expect(() => resolveSettings(options)).toThrow(name),
);

test("assumes https for a bare host and rejects an unsafe seed", () => {
	expect(publicUrl("docs.example.com/guide")).toBe(
		"https://docs.example.com/guide",
	);
	expect(() => publicUrl("http://127.0.0.1/")).toThrow("Unsafe URL");
	expect(() => publicUrl("http://[::1]/")).toThrow("Unsafe URL");
	expect(() => resolveCrawlSettings("localhost:8080")).toThrow("Unsafe URL");
});

test.each([
	["a relative glob", "docs/**"],
	["a query", "/docs/**?x=1"],
	["a fragment", "/docs/#top"],
	["a control character", "/docs/\u0007"],
])("rejects a path filter with %s", (_, glob) =>
	expect(() =>
		resolveCrawlSettings("https://docs.example.com", { include: [glob] }),
	).toThrow("--include"),
);
