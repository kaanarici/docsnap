import { expect, onTestFinished, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { parseArgs } from "../src/cli/args.ts";
import { hashContent } from "../src/core/hash.ts";
import { readPage } from "../src/index.ts";
import { mixedTextImagePdf, scannedPdf } from "./document-binaries.ts";
import { allowTestOrigin, tempDir } from "./fixtures.ts";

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

function fixture() {
	const paths: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			paths.push(path);
			if (path === "/guide.md")
				return new Response(markdown, {
					headers: { "content-type": "text/markdown" },
				});
			if (path === "/mixed.pdf" || path === "/scan.pdf")
				return new Response(
					path === "/mixed.pdf" ? mixedTextImagePdf : scannedPdf,
					{ headers: { "content-type": "application/pdf" } },
				);
			if (path === "/redirect.md")
				return Response.redirect("http://127.0.0.2/private", 302);
			if (path === "/limited.md")
				return new Response("slow down", { status: 429 });
			if (path === "/page.html")
				return new Response(
					"<main><h1>Readable page</h1><p>This is useful static content for a public documentation page, with enough substance to read directly.</p></main>",
					{ headers: { "content-type": "text/html" } },
				);
			if (path === "/app")
				return new Response(
					'<div id="app"></div><script src="/app.js"></script>',
					{ headers: { "content-type": "text/html" } },
				);
			if (path === "/app.md")
				return new Response(
					"# App guide\n\nNative Markdown explains how to configure and use this application without loading scripts.",
					{ headers: { "content-type": "text/markdown" } },
				);
			if (path === "/refs.md")
				return new Response(
					"# First\n\nSelected text[^exception] and ![Diagram][figure].\n\n# Other\n\nOther content.\n\n[^exception]: Available only for annual billing.\n\n    The account must remain active.\n\n[figure]: <./diagram.svg>\n",
					{ headers: { "content-type": "text/markdown" } },
				);
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	allowTestOrigin(server.url.origin);
	return { origin: server.url.origin, paths };
}

test("read returns usable source material without discovering a site", async () => {
	const { origin, paths } = fixture();
	const result = await readPage({ url: `${origin}/guide.md` });
	expect(result).toMatchObject({ ok: true, contentTrust: "unverified_web" });
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("## Limits {#request-limits}");
	expect(result.images).toEqual([
		{ url: `${origin}/timing_(slow).svg`, alt: "Timing diagram" },
	]);
	expect(result.sections.map((section) => section.id)).toEqual([
		"service-guide",
		"request-limits",
		"timing",
		"installation",
	]);
	expect(result.contentHash).toBe(hashContent(result.markdown));
	expect(paths).toEqual(["/guide.md"]);
});

test("read only probes a Markdown alternate when the direct page is unreadable", async () => {
	const { origin, paths } = fixture();
	expect((await readPage({ url: `${origin}/page.html` })).ok).toBe(true);
	expect(paths).toEqual(["/page.html"]);
	paths.length = 0;
	const recovered = await readPage({ url: `${origin}/app` });
	expect(recovered).toMatchObject({ ok: true, sourceUrl: `${origin}/app.md` });
	expect(paths).toEqual(["/app", "/app.md"]);
});

test("section reads retain footnote exceptions and image reference definitions", async () => {
	const { origin } = fixture();
	const result = await readPage({ url: `${origin}/refs.md`, section: "first" });
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).not.toContain("Other content.");
	expect(result.markdown).toContain("Available only for annual billing.");
	expect(result.markdown).toContain("The account must remain active.");
	expect(result.markdown).toContain("[figure]: <./diagram.svg>");
	expect(result.images).toEqual([
		{ url: `${origin}/diagram.svg`, alt: "Diagram" },
	]);
});

test("section reads preserve subheadings, code, table labels and matching links", async () => {
	const { origin } = fixture();
	const result = await readPage({
		url: `${origin}/guide.md`,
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
	expect(result.contentHash).toBe(hashContent(result.markdown));
	const missing = await readPage({
		url: `${origin}/guide.md`,
		section: "false-heading",
	});
	expect(missing).toMatchObject({
		ok: false,
		failureKind: "extract",
		markdown: "",
		error: "Section not found: false-heading",
	});
});

test("partial document reads return native text with explicit missing-page warnings", async () => {
	const { origin } = fixture();
	const result = await readPage({ url: `${origin}/mixed.pdf` });
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	expect(result.markdown).toContain("Readable native page.");
	expect(result.qualityReasons).toContain(
		"Partial PDF content: PDF pages 2 of 2 require OCR",
	);
	expect(result.markdown).not.toContain("require OCR");
	expect(await readPage({ url: `${origin}/scan.pdf` })).toMatchObject({
		ok: false,
		failureKind: "extract",
	});
});

test("read preserves request limits, cancellation and private-network checks", async () => {
	const { origin, paths } = fixture();
	await expect(readPage({ url: "http://127.0.0.2/private" })).rejects.toThrow(
		"Unsafe URL",
	);
	await expect(
		readPage({
			url: `${origin}/guide.md`,
			signal: AbortSignal.abort(new Error("cancelled")),
		}),
	).rejects.toThrow("cancelled");
	expect(paths).toHaveLength(0);
	expect(await readPage({ url: `${origin}/redirect.md` })).toMatchObject({
		ok: false,
		failureKind: "unsafe_url",
	});
	expect(
		await readPage({ url: `${origin}/guide.md`, maxBytes: 64 }),
	).toMatchObject({ ok: false, failureKind: "too_large" });
	expect(await readPage({ url: `${origin}/missing.md` })).toMatchObject({
		ok: false,
		status: 404,
	});
	expect(await readPage({ url: `${origin}/limited.md` })).toMatchObject({
		ok: false,
		status: 429,
	});
});

test("read CLI emits content directly and leaves its working directory empty", async () => {
	const { origin } = fixture();
	const cwd = await tempDir("read-cli");
	const run = async (extra: string[]) => {
		const child = Bun.spawn(
			[
				process.execPath,
				"--preload",
				new URL("./allow-local.ts", import.meta.url).pathname,
				new URL("../src/entry.ts", import.meta.url).pathname,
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
	expect(plain.stdout).toStartWith("# Service guide");
	expect(JSON.parse(plain.stderr)).toMatchObject({
		contentTrust: "unverified_web",
		sourceUrl: `${origin}/guide.md`,
	});
	const json = await run(["--json", "--section", "request-limits"]);
	expect(json.exitCode).toBe(0);
	expect(json.stderr).toBe("");
	expect(JSON.parse(json.stdout)).toMatchObject({
		ok: true,
		section: "request-limits",
		contentTrust: "unverified_web",
	});
	const absent = await run(["--section", "absent"]);
	expect(absent.exitCode).toBe(1);
	expect(absent.stdout).toBe("");
	expect(JSON.parse(absent.stderr)).toMatchObject({ ok: false });
	const absentJson = await run(["--json", "--section", "absent"]);
	expect(absentJson.exitCode).toBe(1);
	expect(absentJson.stdout).toBe("");
	expect(JSON.parse(absentJson.stderr)).toMatchObject({
		ok: false,
		failureKind: "extract",
		markdown: "",
		contentTrust: "unverified_web",
	});
	expect(await readdir(cwd)).toEqual([]);
});

test("read rejects corpus flags and malformed selections", async () => {
	expect(() =>
		parseArgs(["read", "https://example.com", "--out", "corpus"]),
	).toThrow("Unknown read argument");
	expect(() => parseArgs(["read", "https://example.com", "extra"])).toThrow(
		"Unknown read argument",
	);
	await expect(
		readPage({ url: "https://example.com", section: "#bad" }),
	).rejects.toThrow("heading ID");
});
