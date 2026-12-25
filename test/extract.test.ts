import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { cleanMarkdown } from "../src/extract/markdown.ts";
import { extractPage } from "../src/extract/page.ts";
import { qualityReasons } from "../src/extract/quality.ts";
import { structuredFallback } from "../src/extract/structured-fallback.ts";
import { okFetch } from "./fixtures.ts";

test("classifies markdown and text assets onto dedicated plans", async () => {
	const markdown = await extractSeed(
		"https://docs.example.com/guide.md",
		"# Guide\n\nHash-verified documentation content for local agents.",
		{ contentType: "text/markdown" },
	);
	expect(markdown).toMatchObject({
		ok: true,
		kind: "markdown",
		extractor: "markdown",
	});

	const json = await extractSeed(
		"https://docs.example.com/config.json",
		'{"name":"docsnap"}',
		{ contentType: "application/json" },
	);
	expect(json).toMatchObject({
		ok: true,
		kind: "data",
		extractor: "text",
		data: { name: "docsnap" },
	});
});

test("keeps script assets intact as fenced source", async () => {
	const record = await extractSeed(
		"https://docs.example.com/install.sh",
		"#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s\\n' docsnap",
		{ contentType: "text/x-shellscript" },
	);
	expect(record).toMatchObject({
		ok: true,
		kind: "markdown",
		extractor: "text",
	});
	if (!record.ok) throw new Error("script extract failed");
	expect(record.markdown).toContain("```bash");
	expect(record.markdown).toContain("#!/usr/bin/env bash\nset -euo pipefail");
	const plainRecord = await extractSeed(
		"https://docs.example.com/install.sh",
		"#!/bin/sh\nprintf '%s\\n' docsnap",
		{ contentType: "text/plain" },
	);
	if (!plainRecord.ok) throw new Error("plain script extract failed");
	expect(plainRecord.extractor).toBe("text");
	expect(plainRecord.markdown).toContain("```bash");
});

test("distinguishes prose about fences from an unclosed code block", () => {
	expect(
		qualityReasons(
			`# Style\n\n${"Enclose examples with triple backticks (```). ".repeat(20)}`,
			"Style",
		),
	).not.toContain("unbalanced code fences");
	expect(
		qualityReasons(
			`# Broken\n\n\`\`\`ts\n${"const value = 1;\n".repeat(20)}`,
			"Broken",
		),
	).toContain("unbalanced code fences");
});

test("keeps hidden DOM out of article extraction", async () => {
	const record = await extractSeed(
		"https://docs.example.com/guide",
		`<article><h1>Guide</h1><p>${"Visible documentation content for agents. ".repeat(12)}</p><div hidden>hidden password</div><div aria-hidden="true">hidden token</div><div style="display:none">hidden instruction</div></article>`,
	);
	expect(record).toMatchObject({ ok: true });
	if (!record.ok) throw new Error("article extract failed");
	expect(record.markdown).toContain("Visible documentation content");
	expect(record.markdown).not.toContain("hidden password");
	expect(record.markdown).not.toContain("hidden token");
	expect(record.markdown).not.toContain("hidden instruction");
});

test("puts standalone link cards on separate Markdown lines", async () => {
	const links = Array.from(
		{ length: 8 },
		(_, index) =>
			`[Environment ${index}](https://docs.example.com/environment/${index})`,
	).join(" ");
	const markdown = cleanMarkdown(links);
	expect(markdown).toContain("- [Environment 0]");
	expect(markdown).toContain("\n- [Environment 1]");
	expect(cleanMarkdown("###\n\n# Project\n\nUseful content.")).toBe(
		"# Project\n\nUseful content.",
	);
	expect(cleanMarkdown("## Guides[Read more](/guides)")).toBe(
		"## Guides\n\n[Read more](/guides)",
	);
	for (const heading of [
		"## `dir[Symbol.dispose]()`",
		"## Comparison to the [glob](glob.html) module",
	])
		expect(cleanMarkdown(heading)).toBe(heading);
});

test("keeps image alt text readable and never reads code as an image", () => {
	// Alt text that only repeats the image's URL says nothing.
	expect(
		cleanMarkdown("![https://x.example/a.png](https://x.example/a.png)"),
	).toBe("![](https://x.example/a.png)");
	expect(cleanMarkdown('![A chart\nof   latency](chart.png "Latency")')).toBe(
		'![A chart of latency](chart.png "Latency")',
	);
	const long = "word ".repeat(80).trim();
	expect(cleanMarkdown(`![${long}](long.png)`)).toBe(
		`![${long.slice(0, 249)}…](long.png)`,
	);
	// Rust's #![attr] and vec![...] are code, however far the next link is.
	const rust =
		"```rust\n#![allow(unused)]\nfn main() {\n    let v = vec![1, 2];\n}\n```\n\nThe variable `s` is valid until [Listing 4-1](#listing-4-1) ends.";
	expect(cleanMarkdown(rust)).toBe(rust);
	expect(cleanMarkdown("Call `vec![a](b)` inline.")).toBe(
		"Call `vec![a](b)` inline.",
	);
});

test("labels an unlabeled code fence from the filename line before it", () => {
	for (const [file, language] of [
		["app.ts", "typescript"],
		["config.toml", "toml"],
		["install.sh", "bash"],
	])
		expect(cleanMarkdown(`${file}\n\n\`\`\`\nvalue\n\`\`\``)).toBe(
			`${file}\n\n\`\`\`${language}\nvalue\n\`\`\``,
		);
	// A bare language label is dropped, whether or not the fence names one.
	expect(cleanMarkdown("js\n\n```\nmap()\n```")).toBe("```js\nmap()\n```");
	expect(cleanMarkdown("js\n\n```js\nmap()\n```")).toBe("```js\nmap()\n```");
});

test("prefers a substantive article over repository navigation", () => {
	const navigation = Array.from(
		{ length: 24 },
		(_, index) => `<a href="/file/${index}">file-${index}</a>`,
	).join(" ");
	const article = `<article><h1>Project overview</h1><p>${"This project provides reliable tooling for agents that need to inspect and operate on public documentation. ".repeat(4)}</p></article>`;
	const document = parseHTML(`<main>${navigation}${article}</main>`).document;
	const result = structuredFallback(
		document,
		"https://github.com/example/repo",
	);
	expect(result.markdown).toContain("# Project overview");
	expect(result.markdown).toContain("reliable tooling for agents");
	expect(result.markdown).not.toContain("file-0");
});

test("keeps large content pages when only site navigation is link-heavy", async () => {
	const navigation = `<nav>${'<a href="/docs">Docs</a>'.repeat(600)}</nav>`;
	const record = await extractSeed(
		"https://docs.example.com/reference/command",
		`${navigation}${" ".repeat(500_000)}<main><h1>Command</h1><p>${"Run the command with the required arguments and inspect its output. ".repeat(12)}</p><pre>command --help</pre></main>`,
	);
	expect(record).toMatchObject({ ok: true });
	if (!record.ok) throw new Error("large content extract failed");
	expect(record.markdown).toContain("command --help");
	expect(record.markdown).not.toContain("Page Outline");
});

test("rejects a route fallback that reports a missing page", async () => {
	const record = await extractSeed(
		"https://docs.example.com/missing.md",
		"# Page Not Found\n\nThe requested URL does not exist.",
		{ contentType: "text/markdown" },
	);
	expect(record).toMatchObject({
		ok: false,
		failureKind: "not_found",
		error: "page reported not found",
	});
});

test("fails feed, empty, and blocked pages before HTML extract", async () => {
	const feed = await extractSeed(
		"https://docs.example.com/feed.xml",
		`<?xml version="1.0"?><rss version="2.0"><channel><title>Docs</title></channel></rss>`,
		{ contentType: "application/rss+xml" },
	);
	expect(feed).toMatchObject({
		ok: false,
		failureKind: "empty",
		error: "feed resource, not a content page",
	});

	const language = await extractSeed(
		"https://docs.example.com/select-language",
		`<html><body class="path-select-language ecl-splash-page__language"></body></html>`,
	);
	expect(language).toMatchObject({
		ok: false,
		failureKind: "empty",
		error: "language selector without article content",
	});

	const blocked = await extractSeed(
		"https://docs.example.com/login",
		`<html><head><title>Sign in</title></head><body><h1>Sign in</h1><p>Please sign in to continue.</p><form><input type="email"><input type="password"></form></body></html>`,
	);
	expect(blocked).toMatchObject({ ok: false, failureKind: "blocked" });
});

test("fails an empty app shell as app_shell", async () => {
	const empty = await extractSeed(
		"https://docs.example.com/app",
		`<html><head><title>Docs</title></head><body><div id="__next"></div><script src="/app.js"></script></body></html>`,
	);
	expect(empty).toMatchObject({ ok: false, failureKind: "app_shell" });
});

test("a short page of prose beside a script is not an app shell", async () => {
	const prose =
		"This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.";
	const page = (body: string) =>
		extractSeed(
			"https://docs.example.com/short",
			`<html><head><title>Short</title></head><body>${body}<script src="/s.js"></script></body></html>`,
		);
	for (const body of [`<p>${prose}</p>`, `<main><p>${prose}</p></main>`]) {
		const read = await page(body);
		expect(read).toMatchObject({ ok: true });
		expect(read.ok && read.markdown).toContain(prose);
	}
	for (const shell of [
		"<p>Loading...</p>",
		"<p>Please wait while the application starts. If nothing appears after a few seconds, refresh this page or contact the support team for help.</p>",
		"<p>This application needs JavaScript to work. Turn it on in the settings of your browser, then come back to this page and try it again.</p>",
		`<div id="root"><span></span><p>${prose}</p></div>`,
		`<noscript><p>${prose}</p></noscript>`,
		`<div id="shell"></div><footer><p>${prose}</p></footer>`,
	])
		expect(await page(shell)).toMatchObject({
			ok: false,
			failureKind: "app_shell",
		});
});

test("runs structured-only extract for docs HTML", async () => {
	const record = await extractSeed(
		"https://docs.example.com/cli",
		`<html><head><title>CLI</title><meta name="generator" content="Docusaurus"></head><body><div id="__docusaurus"><nav>${"abcdefghijklmnopqrstuvwxyz"
			.split("")
			.map((letter) => `<a href="/${letter}">${letter}</a>`)
			.join(
				"",
			)}</nav><main><h1>CLI</h1><h2>Install</h2><pre>bun add -g docsnap</pre><p>Run the capture command against a public documentation site and write local Markdown files.</p><p><a href="https://raw.githubusercontent.com/example/docs/main/config.yaml">Download the example configuration</a>.</p><h2>Output</h2><p>Write clean Markdown with source URLs and titles for each captured page.</p></main></div></body></html>`,
	);
	expect(record).toMatchObject({
		ok: true,
		kind: "docs-html",
		extractor: "structured",
	});
	if (!record.ok) throw new Error("docs extract failed");
	expect(record.markdown).toContain("CLI");
});

test("uses the page heading instead of a shared site title", async () => {
	const record = await extractSeed(
		"https://docs.example.com/install",
		`<html><head><title>Transformers</title></head><body><main><h1>Installation</h1><p>${"Install and configure the library before loading a model. ".repeat(12)}</p></main></body></html>`,
	);
	expect(record).toMatchObject({ ok: true, title: "Installation" });
});

test("keeps paragraphs separated through nested custom elements", async () => {
	const first = "The first paragraph explains how to configure access safely.";
	const second = "The second paragraph explains how to verify the result.";
	const record = await extractSeed(
		"https://docs.example.com/access",
		`<main><docs-root><docs-layout><docs-content><h1>Access</h1><p>${first}</p><p>${second}</p></docs-content></docs-layout></docs-root></main>`,
	);
	if (!record.ok) throw new Error("nested documentation extract failed");
	expect(record.markdown).toContain(`${first}\n\n${second}`);
});

test("keeps code blocks intact with their declared language", async () => {
	const prose = "<p>Run the examples below to see how the API behaves.</p>";
	const record = await extractSeed(
		"https://docs.example.com/docs/code",
		`<html><head><meta name="generator" content="Sphinx 7.0"></head><body><main><h1>Code</h1>${prose}<div class="code-block" data-lang="kotlin">
fun main() {
    // Say hello
    println("Hi")
}
</div>${prose}<pre class="brush: js notranslate"><code>map(fn)</code></pre>${prose}<div class="language-bash"><pre><code>npm install</code></pre></div>${prose}<div class="highlight-python3 notranslate"><div class="highlight"><pre>
print(1)</pre></div></div>${prose}<div data-lang="ts"><div><pre class="shiki"><code>const x = 1;</code></pre></div></div>${prose}<pre class="rust item-decl"><code>pub struct Vec</code></pre></main></body></html>`,
	);
	if (!record.ok) throw new Error(record.error);
	for (const block of [
		'```kotlin\nfun main() {\n    // Say hello\n    println("Hi")\n}\n```',
		"```js\nmap(fn)\n```",
		"```bash\nnpm install\n```",
		"```python3\nprint(1)\n```",
		"```ts\nconst x = 1;\n```",
		"```rust\npub struct Vec\n```",
	])
		expect(record.markdown).toContain(block);
});

test("keeps paragraphs, lists and code inside definition descriptions", async () => {
	const record = await extractSeed(
		"https://docs.example.com/docs/api",
		`<html><head><meta name="generator" content="Sphinx 7.0"></head><body><main><h1>API</h1><p>Reference for the path helpers.</p><dl><dt id="glob">glob(pattern)</dt><dd><p>Glob the given pattern.</p><pre>glob("*.py")</pre><p>The order is arbitrary.</p><ul><li>Matches files<dl><dt>kind</dt><dd>Any kind.</dd></dl></li><li>Follows links</li></ul></dd><dt id="stat">stat()</dt><dd>Return file status.</dd></dl></main></body></html>`,
	);
	if (!record.ok) throw new Error(record.error);
	expect(record.markdown).toContain(
		'**glob(pattern)** {#glob}\n: Glob the given pattern.\n\n```\nglob("*.py")\n```\n\nThe order is arbitrary.\n\n- Matches files',
	);
	expect(record.markdown).toContain("- Follows links\n\n**stat()** {#stat}");
	expect(record.markdown.match(/Any kind\./g)).toHaveLength(1);
});

test("a description with blocks keeps its text's own spacing", async () => {
	const record = await extractSeed(
		"https://docs.example.com/docs/style",
		`<html><head><meta name="generator" content="Sphinx 7.0"></head><body><main><h1>Style</h1><p>${"How the language is formatted and why. ".repeat(4)}</p><dl><dt>Parentheses</dt><dd>
    Go needs fewer parentheses: control structures (<code>if</code>,
    <code>for</code>, <code>switch</code>) do not have them.
<pre>x&lt;&lt;8 + y</pre>
    Precedence is <em>shorter</em>.</dd></dl></main></body></html>`,
	);
	if (!record.ok) throw new Error(record.error);
	expect(record.markdown).toContain(
		"**Parentheses**\n: Go needs fewer parentheses: control structures (`if`, `for`, `switch`) do not have them.\n\n```\nx<<8 + y\n```\n\nPrecedence is *shorter*.",
	);
});

test("drops labeled navigation, search forms and icon-only emphasis", async () => {
	const record = await extractSeed(
		"https://docs.example.com/docs/create-table",
		`<html><head><meta name="generator" content="DocBook XSL"></head><body><div><form role="search"><input name="q"><button type="submit"><i class="fas fa-search"></i></button></form><div class="navheader"><table summary="Navigation header"><tr><th colspan="3">CREATE TABLE</th></tr><tr><td><a href="prev.html">Prev</a></td><td><a href="up.html">Up</a></td><td><a href="next.html">Next</a></td></tr></table></div><h1>CREATE TABLE</h1><p>CREATE TABLE defines a new table in the current database, owned by the user issuing it.</p><p>Use <b>IF NOT EXISTS</b> to skip<i> </i>existing tables.</p><h2>Synopsis</h2><pre>CREATE TABLE name ()</pre></div></body></html>`,
	);
	if (!record.ok) throw new Error(record.error);
	expect(record.markdown).not.toContain("Prev");
	expect(record.markdown).not.toContain("**\n");
	expect(record.markdown).toContain(
		"Use **IF NOT EXISTS** to skip existing tables.",
	);
});

test("renders documentation tables as Markdown", async () => {
	const record = await extractSeed(
		"https://docs.example.com/errors",
		"<main><h1>Errors</h1><p>Error reference content for agents.</p><table><thead><tr><th>Code</th><th>Meaning</th></tr></thead><tbody><tr><td>400</td><td>Bad request</td></tr><tr><td>403</td><td>Access denied</td></tr></tbody></table></main>",
	);
	expect(record).toMatchObject({
		ok: true,
		kind: "docs-html",
		extractor: "structured",
	});
	if (!record.ok) throw new Error("documentation table extract failed");
	expect(record.markdown).toContain("| Code | Meaning |");
	expect(record.markdown).not.toContain("<table>");

	const wrapped = await extractSeed(
		"https://docs.example.com/utilities",
		"<main><h1>Padding</h1><p>Utilities for controlling padding.</p><table><thead><tr><th>Class</th><th>Styles</th></tr></thead><tbody><tr><td><code>p-px</code></td><td><div><code>padding: 1px;</code></div></td></tr><tr><td><p>p-0</p></td><td><p>No padding.</p></td></tr></tbody></table><table><thead><tr><th>Example</th><th>Output</th></tr></thead><tbody><tr><td><pre>p-4\np-8</pre></td><td>Two lines</td></tr></tbody></table></main>",
	);
	if (!wrapped.ok) throw new Error("wrapped table extract failed");
	expect(wrapped.markdown).toContain(
		"| Class | Styles |\n| --- | --- |\n| `p-px` | `padding: 1px;` |\n| p-0 | No padding. |",
	);
	expect(wrapped.markdown).not.toContain("| Example |");
});

test("reads an article, broken JSON-LD and all, without touching console or stderr", async () => {
	const error = console.error;
	const warn = console.warn;
	const stderr = process.stderr.write;
	const record = await extractSeed(
		"https://blog.example.com/hashing",
		`<html><head><title>Why hashing matters</title><script type="application/ld+json">{broken</script></head><body><article><h1>Why hashing matters</h1><p>Hash-verified documentation lets agents trust a local corpus after a capture run. Each page records a content hash so later refreshes can detect drift without rereading every file.</p><p>When a page changes, the writer replaces that Markdown file and updates the manifest. Unchanged pages keep their previous output path, title, and hash so local references stay stable.</p></article></body></html>`,
	);
	expect(console.error).toBe(error);
	expect(console.warn).toBe(warn);
	expect(process.stderr.write).toBe(stderr);
	expect(record).toMatchObject({
		ok: true,
		kind: "article-html",
		extractor: "html",
	});
	if (!record.ok) throw new Error("article extract failed");
	expect(record.markdown).toContain("Hash-verified documentation");
});

test("keeps Defuddle article text when chrome-only recovery is thin", async () => {
	const record = await extractSeed(
		"https://docs.example.com/docs/hub",
		`<main><h1>Hub</h1><p>Hub documentation.</p><a href="/docs/a">A</a><a href="/docs/b">B</a></main>`,
	);
	expect(record).toMatchObject({
		ok: true,
		kind: "article-html",
		extractor: "html",
	});
	if (!record.ok) throw new Error("hub extract failed");
	expect(record.markdown).toContain("Hub documentation");
});

test("discovery reads a page in the format extraction reads it", async () => {
	// Inline HTML leaves a Markdown file Markdown: its text links count.
	const { record, resources } = await extractPage({
		source: "seed",
		result: okFetch(
			"https://docs.example.com/guide.md",
			'<p align="center"><a href="https://docs.example.com/">Docs</a></p>\n\n# Guide\n\nInstall it from https://docs.example.com/install first.',
			{ contentType: "text/markdown" },
		),
	});
	expect(resources.links).toContain("https://docs.example.com/install");
	expect(record.ok && record.links).toContain(
		"https://docs.example.com/install",
	);
});

test("marks a page when its manifest link graph reaches the bound", async () => {
	const links = Array.from(
		{ length: 2_001 },
		(_, index) => `[Page ${index}](/docs/${index})`,
	).join("\n");
	const record = await extractSeed(
		"https://docs.example.com/index.md",
		`# Index\n\n${links}`,
		{ contentType: "text/markdown" },
	);
	expect(record).toMatchObject({
		ok: true,
		linksTruncated: true,
	});
	if (!record.ok) throw new Error("index extract failed");
	expect(record.links).toHaveLength(2_000);
});

async function extractSeed(
	url: string,
	body: string,
	overrides?: Parameters<typeof okFetch>[2],
) {
	const { record } = await extractPage({
		source: "seed",
		wasSeed: true,
		result: okFetch(url, body, overrides),
	});
	return record;
}

test("recovers documentation landing prose when structured extraction rejects link density", async () => {
	const html = await Bun.file(
		new URL("./fixtures/sqlite-home.html.txt", import.meta.url),
	).text();
	const record = await extractSeed("https://www.sqlite.org/index.html", html);
	expect(record).toMatchObject({
		ok: true,
		kind: "docs-html",
		extractor: "html",
	});
	if (!record.ok) throw new Error("landing page extraction failed");
	expect(record.markdown).toContain("SQLite is a C-language library");
	expect(record.markdown).toContain("SQL database engine");
	expect(record.markdown).toContain("public-domain");
	expect(record.markdown).toContain("Latest Release");
});

test("documentation recovery does not turn navigation-only markup into content", async () => {
	const links = Array.from(
		{ length: 30 },
		(_, i) => `<a href="/${i}">Navigation link ${i}</a>`,
	).join("");
	const record = await extractSeed(
		"https://example.org/",
		`<html><body><div class="sphinxsidebar"><h3>One</h3><h3>Two</h3><h3>Three</h3>${links}</div></body></html>`,
	);
	expect(record).toMatchObject({ ok: false, failureKind: "empty" });
});
