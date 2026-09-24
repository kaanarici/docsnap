import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { parseArgs } from "../src/command/args.ts";
import { hashContent } from "../src/core/hash.ts";
import { InputError, read } from "../src/index.ts";
import { mixedTextImagePdf, scannedPdf } from "./document-binaries.ts";
import { htmlResponse, markdownResponse, serve, tempDir } from "./fixtures.ts";

const markdown = `# Service guide

Introductory text describes a public service with documented limits.

## Limits {#request-limits}

Requests are counted per account, per day.

| Plan | Requests/day |
| --- | --- |
| Pro | 100 |

### Timing

![Timing diagram](./timing_(slow).svg "Measured timing")
[Protocol](./protocol.md)

~~~md
## False heading
![Not an image](./fake.png)
~~~

## Installation

Install the client with the package manager.
[Download](./download)
`;

const readablePage =
	"<main><h1>Readable page</h1><p>This is useful static content for a public documentation page, with enough substance to read directly.</p></main>";

function fixture() {
	return serve((path) => {
		if (path === "/guide.md") return markdownResponse(markdown);
		if (path === "/mixed.pdf" || path === "/scan.pdf")
			return new Response(
				path === "/mixed.pdf" ? mixedTextImagePdf : scannedPdf,
				{ headers: { "content-type": "application/pdf" } },
			);
		if (path === "/redirect.md")
			return Response.redirect("http://127.0.0.2/private", 302);
		if (path === "/moved") return Response.redirect("/page.html", 301);
		if (path === "/limited.md")
			return new Response("slow down", {
				status: 429,
				headers: { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" },
			});
		if (path === "/page.html") return htmlResponse(readablePage);
		if (path === "/app")
			return htmlResponse(
				'<div id="app"></div><script src="/app.js"></script>',
			);
		if (path === "/app.md")
			return markdownResponse(
				"# App guide\n\nNative Markdown explains how to configure and use this application without loading scripts.",
			);
		if (path === "/refs.md")
			return markdownResponse(
				"# First\n\nSelected text[^exception] and ![Diagram][figure].\n\n# Other\n\nOther content.\n\n[^exception]: Available only for annual billing.\n\n    The account must remain active.\n\n[figure]: <./diagram.svg>\n",
			);
		if (path === "/structured")
			return htmlResponse(
				`<html><head><title>Widget</title><script type="application/ld+json">{"@type":"Product","name":"Widget","offers":{"price":"9.99"}}</script><script type="application/ld+json">{broken</script></head><body>${readablePage}</body></html>`,
			);
		return undefined;
	});
}

test("read returns usable source material without discovering a site", async () => {
	const { origin, requests } = fixture();
	const result = await read(`${origin}/guide.md`);
	expect(result).toMatchObject({
		ok: true,
		contentTrust: "unverified_web",
		url: `${origin}/guide.md`,
		finalUrl: `${origin}/guide.md`,
		source: "seed",
		wasSeed: true,
		title: "Service guide",
	});
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("## Limits {#request-limits}");
	expect(result.images).toEqual([
		{ url: `${origin}/timing_(slow).svg`, alt: "Timing diagram" },
	]);
	expect(result.links).toEqual([`${origin}/protocol.md`, `${origin}/download`]);
	expect(result.sections.map((section) => section.id)).toEqual([
		"service-guide",
		"request-limits",
		"timing",
		"installation",
	]);
	expect(result.contentHash).toBe(hashContent(result.markdown));
	expect(result.sourceHash).toBe(hashContent(markdown));
	// Only asked-for captures appear on the page.
	expect(result.raw).toBeUndefined();
	expect(result.screenshot).toBeUndefined();
	expect(requests).toEqual(["/guide.md"]);
});

test("read only probes a Markdown alternate when the direct page is unreadable", async () => {
	const { origin, requests } = fixture();
	expect((await read(`${origin}/page.html`)).ok).toBe(true);
	expect(requests).toEqual(["/page.html"]);
	requests.length = 0;
	const recovered = await read(`${origin}/app`);
	expect(recovered).toMatchObject({ ok: true, sourceUrl: `${origin}/app.md` });
	expect(requests).toEqual(["/app", "/app.md"]);
});

test("a page's links and images list only public URLs", async () => {
	const { origin } = serve((path) =>
		path === "/links"
			? htmlResponse(
					`<main><h1>Links</h1><p>${"Links to public and private places. ".repeat(6)}</p><p><a href="https://docs.example.com/public">Public</a> <a href="http://localhost:3000/admin">Local</a> <a href="http://10.0.0.1/internal">Internal</a> <a href="file:///etc/passwd">File</a> <img src="http://127.0.0.1/pixel.png" alt="Pixel"> <img src="https://docs.example.com/logo.png" alt="Logo"></p></main>`,
				)
			: undefined,
	);
	const page = await read(`${origin}/links`);
	if (!page.ok) throw new Error(page.error);
	expect(page.links).toEqual(["https://docs.example.com/public"]);
	expect(page.images).toEqual([
		{ url: "https://docs.example.com/logo.png", alt: "Logo" },
	]);
});

test("read follows redirects and records every hop", async () => {
	const { origin } = fixture();
	expect(await read(`${origin}/moved`)).toMatchObject({
		ok: true,
		url: `${origin}/moved`,
		finalUrl: `${origin}/page.html`,
		redirects: [
			{
				from: `${origin}/moved`,
				to: `${origin}/page.html`,
				type: "http",
				status: 301,
			},
		],
	});
});

test("raw keeps the fetched source only when asked: text, or a document's bytes", async () => {
	const { origin } = fixture();
	const html = await read(`${origin}/page.html`, { raw: true });
	expect(html.ok && html.raw).toBe(readablePage);
	const source = await read(`${origin}/guide.md`, { raw: true });
	expect(source.ok && source.raw).toBe(markdown);
	// A document's source is its bytes.
	const pdf = await read(`${origin}/mixed.pdf`, { raw: true });
	expect(pdf.ok && pdf.raw).toEqual(mixedTextImagePdf);
});

test("read returns the JSON-LD a page publishes and skips malformed blocks", async () => {
	const { origin } = fixture();
	const page = await read(`${origin}/structured`);
	expect(page).toMatchObject({
		ok: true,
		jsonLd: [{ "@type": "Product", name: "Widget", offers: { price: "9.99" } }],
	});
	// JSON-LD is metadata, not page content.
	expect(page.ok && page.markdown).not.toContain("Product");
	const plain = await read(`${origin}/page.html`);
	expect(plain.ok && plain.jsonLd).toBeUndefined();
});

test("section reads retain footnote exceptions and image reference definitions", async () => {
	const { origin } = fixture();
	const result = await read(`${origin}/refs.md`, { section: "first" });
	if (!result.ok) throw new Error(result.error);
	expect(result.section).toBe("first");
	expect(result.markdown).not.toContain("Other content.");
	expect(result.markdown).toContain("Available only for annual billing.");
	expect(result.markdown).toContain("The account must remain active.");
	// Reference definitions resolve against the page, like inline links.
	expect(result.markdown).toContain(`[figure]: ${origin}/diagram.svg`);
	expect(result.images).toEqual([
		{ url: `${origin}/diagram.svg`, alt: "Diagram" },
	]);
});

test("section reads preserve subheadings, code, table labels and matching links", async () => {
	const { origin } = fixture();
	const result = await read(`${origin}/guide.md`, {
		section: "request-limits",
	});
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toStartWith("## Limits {#request-limits}");
	expect(result.markdown).toContain("Requests/day");
	expect(result.markdown).toContain("### Timing");
	expect(result.markdown).toContain("## False heading");
	expect(result.markdown).not.toContain("## Installation");
	expect(result.links).toEqual([`${origin}/protocol.md`]);
	expect(result.images).toHaveLength(1);
	expect(result.sections.map((section) => section.id)).toEqual([
		"request-limits",
		"timing",
	]);
	expect(result.contentHash).toBe(hashContent(result.markdown));
	const missing = await read(`${origin}/guide.md`, {
		section: "false-heading",
	});
	expect(missing).toMatchObject({
		ok: false,
		failureKind: "extract",
		error: "Section not found: false-heading",
		contentTrust: "unverified_web",
	});
	expect(missing).not.toHaveProperty("markdown");
});

test("without OCR, partial document reads return native text with explicit missing-page warnings", async () => {
	const { origin } = fixture();
	const result = await read(`${origin}/mixed.pdf`, { ocr: false });
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("Readable native page.");
	expect(result.qualityReasons).toContain(
		"Partial PDF content: PDF pages 2 of 2 require OCR",
	);
	expect(result.markdown).not.toContain("require OCR");
	expect(await read(`${origin}/scan.pdf`, { ocr: false })).toMatchObject({
		ok: false,
		failureKind: "extract",
	});
});

test("read preserves request limits, cancellation and private-network checks", async () => {
	const { origin, requests } = fixture();
	await expect(read("http://127.0.0.2/private")).rejects.toThrow("Unsafe URL");
	await expect(read("http://127.0.0.2/private")).rejects.toBeInstanceOf(
		InputError,
	);
	await expect(
		read(`${origin}/guide.md`, {
			signal: AbortSignal.abort(new Error("cancelled")),
		}),
	).rejects.toThrow("cancelled");
	expect(requests).toHaveLength(0);
	expect(await read(`${origin}/redirect.md`)).toMatchObject({
		ok: false,
		failureKind: "unsafe_url",
	});
	expect(await read(`${origin}/guide.md`, { maxBytes: 64 })).toMatchObject({
		ok: false,
		failureKind: "too_large",
	});
	expect(await read(`${origin}/missing.md`)).toMatchObject({
		ok: false,
		status: 404,
		failureKind: "not_found",
	});
	expect(await read(`${origin}/limited.md`)).toMatchObject({
		ok: false,
		status: 429,
		retryAt: "2015-10-21T07:28:00.000Z",
	});
});

test("a rate limit is asked again only after the short wait it names", async () => {
	const hits = new Map<string, number>();
	const { origin } = serve((path) => {
		hits.set(path, (hits.get(path) ?? 0) + 1);
		const waits: Record<string, string | undefined> = {
			"/long": "60",
			"/short": "0",
			"/unnamed": undefined,
		};
		return new Response("slow down", {
			status: 429,
			headers: waits[path] === undefined ? {} : { "retry-after": waits[path] },
		});
	});
	const long = await read(`${origin}/long`);
	expect(long).toMatchObject({ ok: false, status: 429 });
	expect(Date.parse((long as { retryAt: string }).retryAt)).toBeGreaterThan(
		Date.now() + 50_000,
	);
	await read(`${origin}/short`);
	await read(`${origin}/unnamed`);
	expect(Object.fromEntries(hits)).toEqual({
		"/long": 1,
		"/short": 2,
		"/unnamed": 1,
	});
});

test("an unrecoverable app shell fails as app_shell when Chrome is off", async () => {
	const { origin } = serve((path) =>
		path === "/app"
			? htmlResponse('<div id="root"></div><script src="/app.js"></script>')
			: undefined,
	);
	expect(await read(`${origin}/app`, { render: "never" })).toMatchObject({
		ok: false,
		failureKind: "app_shell",
		contentTrust: "unverified_web",
	});
});

test("read CLI prints content on stdout and source metadata on stderr", async () => {
	const { origin } = fixture();
	const cwd = await tempDir("read-cli");
	const run = async (extra: string[]) => {
		const child = Bun.spawn(
			[
				process.execPath,
				"--preload",
				new URL("./allow-local.ts", import.meta.url).pathname,
				new URL("../src/cli/entry.ts", import.meta.url).pathname,
				"read",
				`${origin}/guide.md`,
				...extra,
			],
			{
				cwd,
				env: { ...process.env, DOCSNAP_TEST_ORIGIN: origin },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return { exitCode, stdout, stderr };
	};
	const plain = await run([]);
	expect(plain.exitCode).toBe(0);
	expect(plain.stdout).toStartWith("# Service guide {#service-guide}\n");
	expect(plain.stdout).toEndWith(`[Download](${origin}/download)\n`);
	expect(JSON.parse(plain.stderr)).toEqual({
		contentTrust: "unverified_web",
		sourceUrl: `${origin}/guide.md`,
		title: "Service guide",
		warnings: [],
	});
	const json = await run(["--json", "--section", "request-limits"]);
	expect(json.exitCode).toBe(0);
	expect(JSON.parse(json.stdout)).toMatchObject({
		ok: true,
		section: "request-limits",
		contentTrust: "unverified_web",
		tables: [
			[
				["Plan", "Requests/day"],
				["Pro", "100"],
			],
		],
	});
	const text = await run(["-f", "text"]);
	expect(text.exitCode).toBe(0);
	expect(text.stdout).toContain("Plan\tRequests/day\nPro\t100");
	expect(text.stdout).not.toContain("{#request-limits}");
	const absent = await run(["--section", "absent"]);
	expect(absent.exitCode).toBe(1);
	expect(absent.stdout).toBe("");
	expect(JSON.parse(absent.stderr)).toMatchObject({
		ok: false,
		message: "Section not found: absent",
		error: { code: "EXTRACT", retryable: false },
	});
	// With --json a failed read is still one JSON page on stdout.
	const absentJson = await run(["--json", "--section", "absent"]);
	expect(absentJson.exitCode).toBe(1);
	expect(absentJson.stderr).toBe("");
	expect(JSON.parse(absentJson.stdout)).toMatchObject({
		ok: false,
		failureKind: "extract",
		contentTrust: "unverified_web",
	});
	expect(await readdir(cwd)).toEqual([]);
});

test("read accepts output flags but rejects crawl flags and extra arguments", async () => {
	expect(
		parseArgs(["read", "https://example.com", "--out", "page.md"]),
	).toMatchObject({ command: "read", options: { out: "page.md" } });
	expect(() =>
		parseArgs(["read", "https://example.com", "--max", "2"]),
	).toThrow("Unknown read argument: --max");
	expect(() => parseArgs(["read", "https://example.com", "extra"])).toThrow(
		"Unexpected argument: extra",
	);
	await expect(
		read("https://example.com", { section: "#bad" }),
	).rejects.toThrow("heading ID");
});
