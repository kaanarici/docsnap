import { expect, onTestFinished, test } from "bun:test";
import type { Page, ReadResult } from "../src/core/types.ts";
import { documentPayload } from "../src/fetch/body.ts";
import { read } from "../src/index.ts";
import { setTestOriginForTests } from "../src/security/url.ts";
import { pageJson, render } from "../src/write/formats.ts";

type Route = [body: string | Uint8Array<ArrayBuffer>, contentType: string];

// Serves fixed responses on a loopback origin the URL safety checks accept
// for this test only (what allowTestOrigin in test/fixtures.ts does).
function serve(routes: Record<string, Route>) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const route = routes[new URL(request.url).pathname];
			return route
				? new Response(route[0], { headers: { "content-type": route[1] } })
				: new Response("missing", { status: 404 });
		},
	});
	const origin = `http://127.0.0.1:${server.port}`;
	setTestOriginForTests(origin);
	onTestFinished(() => {
		setTestOriginForTests(undefined);
		server.stop(true);
	});
	return origin;
}

function page(result: ReadResult): Page {
	if (!result.ok) throw new Error(`read failed: ${result.error}`);
	return result;
}

const readUrl = (url: string) => read(url, { render: "never" });

test("reads JSON as data, keeping every digit of the source", async () => {
	const json =
		'{"id":12345678901234567890,"tags":["a"],"empty":{},"note":"a,b:{c}"}';
	const origin = serve({ "/v1/item": [json, "application/json"] });
	const item = page(await readUrl(`${origin}/v1/item`));
	expect(item).toMatchObject({
		kind: "data",
		extractor: "text",
		title: "item",
	});
	// Minified JSON is re-indented token by token, not re-serialized.
	expect(item.markdown).toContain(
		'```json\n{\n  "id": 12345678901234567890,\n  "tags": [\n    "a"\n  ],\n  "empty": {},\n  "note": "a,b:{c}"\n}\n```',
	);
	// Data is the parsed value, as lossy as any JavaScript JSON consumer.
	expect(item.data).toEqual(JSON.parse(json));
	expect(item.qualityReasons).toEqual([]);
});

test("renders a JSON list of records as a table that round-trips", async () => {
	const tricky = "pipe | star * under_score [link](x) <b> & ~s~ `code` \\ end";
	const origin = serve({
		"/users.json": [
			JSON.stringify([
				{ id: 1, name: tricky, active: true },
				{ id: 2, name: "two\nlines", email: null },
			]),
			// Raw file hosts serve JSON as text/plain; the extension decides.
			"text/plain; charset=utf-8",
		],
	});
	const users = page(await readUrl(`${origin}/users.json`));
	expect(users.kind).toBe("data");
	expect(users.markdown).toContain("| id | name | active | email |");
	expect(render(users, "tables")).toBe(
		`${JSON.stringify(
			[
				[
					["id", "name", "active", "email"],
					["1", tricky, "true", ""],
					["2", "two lines", "", ""],
				],
			],
			null,
			2,
		)}\n`,
	);
	expect(render(users, "csv")).toBe(
		`id,name,active,email\n1,${tricky},true,\n2,two lines,,\n`,
	);
	expect(users.data).toEqual([
		{ id: 1, name: tricky, active: true },
		{ id: 2, name: "two\nlines", email: null },
	]);
});

test("reads JSON Lines, YAML, TOML, and XML with their parsed values", async () => {
	const origin = serve({
		"/events.jsonl": [
			'{"t":1,"e":"a"}\n{"t":2,"e":"b"}\nnot json\n',
			"application/octet-stream",
		],
		"/ci.yml": [
			"name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu\n",
			"text/plain",
		],
		"/Cargo.toml": [
			'[package]\nname = "x"\nreleased = 2026-09-01\n',
			"text/plain",
		],
		"/pom.xml": [
			'<project a="1"><dep>x</dep><dep>y</dep></project>',
			"text/plain",
		],
		"/tsconfig.json": [
			'{\n  // comments are fine\n  "strict": true,\n}\n',
			"application/json",
		],
	});
	const events = page(await readUrl(`${origin}/events.jsonl`));
	expect(events.data).toEqual([
		{ t: 1, e: "a" },
		{ t: 2, e: "b" },
	]);
	expect(events.markdown).toContain("| t | e |\n| --- | --- |\n| 1 | a |");
	expect(events.qualityReasons).toEqual(["1 line is not JSON"]);

	const yaml = page(await readUrl(`${origin}/ci.yml`));
	expect(yaml.markdown).toContain("```yaml\nname: CI\non: [push]");
	expect(yaml.data).toEqual({
		name: "CI",
		on: ["push"],
		jobs: { test: { "runs-on": "ubuntu" } },
	});

	const toml = page(await readUrl(`${origin}/Cargo.toml`));
	expect(toml.markdown).toContain('```toml\n[package]\nname = "x"');
	// Data is plain JSON: TOML dates become strings.
	expect(toml.data).toEqual({ package: { name: "x", released: "2026-09-01" } });

	const xml = page(await readUrl(`${origin}/pom.xml`));
	expect(xml.markdown).toContain("```xml\n<project");
	expect(xml.data).toEqual({ project: { "@a": "1", dep: ["x", "y"] } });

	const jsonc = page(await readUrl(`${origin}/tsconfig.json`));
	expect(jsonc.markdown).toContain("// comments are fine");
	expect(jsonc.data).toEqual({ strict: true });
});

test("keeps an invalid data file's text and says why it has no data", async () => {
	const origin = serve({ "/broken.yaml": ["a: [1, 2\nb", "application/yaml"] });
	const broken = page(await readUrl(`${origin}/broken.yaml`));
	expect(broken.markdown).toContain("```yaml\na: [1, 2\nb\n```");
	expect(broken.data).toBeUndefined();
	expect(broken.qualityReasons).toEqual([
		expect.stringMatching(/^invalid YAML: /),
	]);
});

test("keeps binary bodies as bytes and decodes text whatever the label", () => {
	const kept = (url: string, contentType: string, body: Uint8Array) =>
		documentPayload(
			{
				url,
				status: 200,
				headers: new Headers({ "content-type": contentType }),
				body,
			},
			body,
		) !== undefined;
	const text = (value: string) => new TextEncoder().encode(value);
	// Object stores label everything octet-stream; JSON is still text.
	expect(
		kept("https://x.test/a.json", "application/octet-stream", text('{"a":1}')),
	).toBe(false);
	expect(
		kept(
			"https://x.test/a",
			"application/octet-stream",
			Uint8Array.from([0x50, 0x4b, 3, 4, 20, 0]),
		),
	).toBe(true);
	expect(
		kept(
			"https://x.test/a.png",
			"text/plain",
			Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
		),
	).toBe(true);
	expect(
		kept(
			"https://x.test/song",
			"audio/mpeg",
			Uint8Array.from([0xff, 0xfb, 0x90]),
		),
	).toBe(true);
	expect(
		kept("https://x.test/report.pdf", "text/html", text("<h1>Not a PDF</h1>")),
	).toBe(false);
	expect(
		kept(
			"https://x.test/notes.txt",
			"text/plain",
			text("ID3 tags are metadata"),
		),
	).toBe(false);
	expect(kept("https://x.test/logo.svg", "image/svg+xml", text("<svg/>"))).toBe(
		false,
	);
	expect(
		kept("https://x.test/data.tsv", "text/plain", text("a\tb\n1\t2\n")),
	).toBe(true);
});

test("refuses media and archives by name instead of decoding them", async () => {
	const origin = serve({
		"/clip.mp4": [
			Uint8Array.from([
				0,
				0,
				0,
				0x18,
				...new TextEncoder().encode("ftypisom"),
				0,
				0,
				2,
				0,
			]),
			"video/mp4",
		],
		"/download": [
			Uint8Array.from([0x50, 0x4b, 3, 4, 20, 0, 0, 0, 8, 0]),
			"application/octet-stream",
		],
	});
	expect(await readUrl(`${origin}/clip.mp4`)).toMatchObject({
		ok: false,
		failureKind: "unsupported",
		error: "unsupported content type: video/mp4",
	});
	expect(await readUrl(`${origin}/download`)).toMatchObject({
		ok: false,
		failureKind: "unsupported",
		error:
			"unsupported content type: application/octet-stream (bytes are application/zip)",
	});
});

test("reads CSV and TSV as tables that write back as CSV", async () => {
	const origin = serve({
		"/people.csv": [
			'name,city\n"Doe, Jane",Zürich\nBob,"Says ""hi"""\n',
			"text/csv",
		],
		"/people.tsv": [
			"name\tnote\nJane\ta, b, c\nBob\tx|y\n",
			"text/tab-separated-values",
		],
	});
	const csv = page(await readUrl(`${origin}/people.csv`));
	expect(csv.kind).toBe("data");
	expect(render(csv, "csv")).toBe(
		'name,city\n"Doe, Jane",Zürich\nBob,"Says ""hi"""\n',
	);
	const tsv = page(await readUrl(`${origin}/people.tsv`));
	expect(tsv.kind).toBe("data");
	expect(render(tsv, "tables")).toBe(
		`${JSON.stringify(
			[
				[
					["name", "note"],
					["Jane", "a, b, c"],
					["Bob", "x|y"],
				],
			],
			null,
			2,
		)}\n`,
	);
	expect(render(tsv, "csv")).toBe('name,note\nJane,"a, b, c"\nBob,x|y\n');
});

test("reads RSS and Atom feeds as their entries, with the feed as data", async () => {
	const rss = `<?xml version="1.0"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
		<title>Release notes</title><link>https://example.com/</link><description>What shipped</description>
		<item><title>v2 &amp; more</title><link>/blog/v2</link><pubDate>Tue, 01 Sep 2026 10:00:00 GMT</pubDate><dc:creator>Ada</dc:creator><description>&lt;p&gt;Faster &lt;b&gt;builds&lt;/b&gt;.&lt;/p&gt;</description></item>
		<item><title># not a heading</title><link>/blog/v1</link></item>
	</channel></rss>`;
	const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Changes</title>
		<entry><title type="html">&lt;i&gt;Beta&lt;/i&gt; opens</title><link rel="alternate" href="/news/beta"/><updated>2026-09-02T00:00:00Z</updated><summary>Try it.</summary></entry>
	</feed>`;
	const origin = serve({
		"/feed.xml": [rss, "application/rss+xml"],
		"/atom": [atom, "application/atom+xml"],
	});
	const feed = page(await readUrl(`${origin}/feed.xml`));
	expect(feed.kind).toBe("feed");
	expect(feed.title).toBe("Release notes");
	expect(feed.markdown).toContain(`## [v2 & more](${origin}/blog/v2)`);
	expect(feed.markdown).toContain("2026-09-01 · Ada");
	expect(feed.markdown).toContain("Faster builds.");
	// Entry titles stay link text; they never become Markdown structure.
	expect(feed.markdown).toContain(`## [# not a heading](${origin}/blog/v1)`);
	expect(feed.data).toMatchObject({
		format: "rss",
		entries: [
			{ title: "v2 & more", link: `${origin}/blog/v2`, author: "Ada" },
			{ link: `${origin}/blog/v1` },
		],
	});
	const changes = page(await readUrl(`${origin}/atom`));
	expect(changes.data).toMatchObject({
		format: "atom",
		entries: [{ title: "Beta opens", link: `${origin}/news/beta` }],
	});
});

test("a crawl from a feed follows its entries without keeping the feed as a page", async () => {
	const { crawl } = await import("../src/index.ts");
	const rss = `<rss version="2.0"><channel><title>Posts</title>
		<item><title>One</title><link>/posts/one</link></item></channel></rss>`;
	const origin = serve({
		"/posts/": [
			'<main><h1>Posts</h1><p>All the posts we have written about the project.</p><a href="/posts/feed.xml">Feed</a></main>',
			"text/html",
		],
		"/posts/feed.xml": [rss, "application/rss+xml"],
		"/posts/one": [
			"<main><h1>One</h1><p>The first post explains why the project exists.</p></main>",
			"text/html",
		],
		"/robots.txt": ["User-agent: *\nAllow: /\n", "text/plain"],
	});
	const pages: string[] = [];
	for await (const result of crawl(`${origin}/posts/feed.xml`, {
		render: "never",
	}))
		if (result.ok) pages.push(new URL(result.finalUrl).pathname);
	expect(pages).toEqual(["/posts/one"]);
});

// A PNG of width by height transparent pixels, or only its header.
function png(width: number, height: number, pixels = true) {
	const chunk = (type: string, data: Uint8Array) => {
		const body = new Uint8Array([...new TextEncoder().encode(type), ...data]);
		const out = new DataView(new ArrayBuffer(12 + data.length));
		out.setUint32(0, data.length);
		new Uint8Array(out.buffer).set(body, 4);
		out.setUint32(8 + data.length, Bun.hash.crc32(body));
		return new Uint8Array(out.buffer);
	};
	const header = new DataView(new ArrayBuffer(13));
	header.setUint32(0, width);
	header.setUint32(4, height);
	header.setUint8(8, 8); // bit depth
	header.setUint8(9, 6); // RGBA
	const rows = new Uint8Array(height * (1 + width * 4));
	return Uint8Array.from([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...chunk("IHDR", new Uint8Array(header.buffer)),
		...(pixels
			? chunk("IDAT", Bun.deflateSync(rows, { library: "zlib" }))
			: []),
		...chunk("IEND", new Uint8Array()),
	]);
}

test("reads an image's format and size from its header", async () => {
	const origin = serve({
		"/dot.png": [png(3, 2), "image/png"],
		"/huge.png": [png(20_000, 20_000, false), "image/png"],
		"/cut.png": [png(3, 2).subarray(0, 20), "image/png"],
	});
	const dot = page(
		await read(`${origin}/dot.png`, {
			render: "never",
			ocr: false,
			raw: true,
		}),
	);
	// The source itself stays available as bytes, and as a size in JSON.
	expect(dot.raw).toEqual(png(3, 2));
	expect(pageJson(dot)).toMatchObject({ rawBytes: png(3, 2).byteLength });
	expect(pageJson(dot)).not.toHaveProperty("raw");
	expect(dot).toMatchObject({
		kind: "image",
		title: "dot.png",
		markdown: `# dot.png {#dotpng}\n\n![dot.png](${origin}/dot.png)`,
		data: { format: "png", width: 3, height: 2 },
	});
	// A header can claim a canvas no one should decode.
	expect(await readUrl(`${origin}/huge.png`)).toMatchObject({
		ok: false,
		failureKind: "too_large",
		error: "image exceeds 100000000 pixels",
	});
	expect(await readUrl(`${origin}/cut.png`)).toMatchObject({
		ok: false,
		failureKind: "extract",
		error: expect.stringMatching(/^unreadable image: /),
	});
});

test("reads a notebook as its cells and their text output", async () => {
	const notebook = {
		nbformat: 4,
		metadata: { kernelspec: { language: "python" } },
		cells: [
			{
				cell_type: "markdown",
				source: ["# Loading data\n", "\n", "First we load."],
			},
			{
				cell_type: "code",
				source: "rows = load()\nlen(rows)",
				outputs: [
					{ output_type: "stream", name: "stdout", text: ["loaded\n"] },
					{
						output_type: "execute_result",
						data: { "text/plain": "3", "text/html": "<b>3</b>" },
					},
					{
						output_type: "display_data",
						data: { "image/png": "iVBORw0KGgo=" },
					},
				],
			},
			{
				cell_type: "code",
				source: "rows[9]",
				outputs: [
					{
						output_type: "error",
						ename: "IndexError",
						evalue: "list index out of range",
						traceback: [
							"\u001b[0;31mIndexError\u001b[0m: list index out of range",
						],
					},
				],
			},
		],
	};
	const origin = serve({
		"/analysis.ipynb": [JSON.stringify(notebook), "application/x-ipynb+json"],
	});
	const notes = page(await readUrl(`${origin}/analysis.ipynb`));
	expect(notes).toMatchObject({ kind: "markdown", title: "Loading data" });
	expect(notes.markdown).toBe(
		[
			"# Loading data {#loading-data}",
			"First we load.",
			"```python\nrows = load()\nlen(rows)\n```",
			"```output\nloaded\n```",
			"```output\n3\n```",
			"```python\nrows[9]\n```",
			"```output\nIndexError: list index out of range\n```",
		].join("\n\n"),
	);
});

test("reads what a malformed notebook holds, and no language can break its fences", async () => {
	const notebook = (language: string) => ({
		metadata: {
			kernelspec: { language },
			language_info: { name: "python" },
		},
		cells: [
			null,
			{ cell_type: "code", source: "x = 1", outputs: {} },
			{
				cell_type: "code",
				source: "y = 2",
				outputs: [{ traceback: "not a list", text: "2" }],
			},
		],
	});
	const origin = serve({
		// A backtick stops the line from opening a fence at all.
		"/tick.ipynb": [
			JSON.stringify(notebook("py`thon")),
			"application/x-ipynb+json",
		],
		// A line break would end the opening line and inject Markdown.
		"/break.ipynb": [
			JSON.stringify(notebook("py\n```\n# injected")),
			"application/x-ipynb+json",
		],
	});
	for (const path of ["/tick.ipynb", "/break.ipynb"]) {
		const notes = page(await readUrl(`${origin}${path}`));
		expect(notes.markdown).toBe(
			[
				"```python\nx = 1\n```",
				"```python\ny = 2\n```",
				"```output\n2\n```",
			].join("\n\n"),
		);
	}
});

test("reads an SVG image as its title, description, and drawn text", async () => {
	const svg = `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 400 200">
	<title>Request flow</title>
	<desc>How a request reaches a server</desc>
	<style>text { font: 12px sans-serif }</style>
	<text x="10" y="20">Client</text>
	<text x="10" y="60"><tspan x="10" dy="0">Load</tspan><tspan x="10" dy="14">balancer</tspan></text>
	<switch>
		<foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml">Server <b>pool</b><div>primary</div></div></foreignObject>
		<text>Server pool</text>
	</switch>
</svg>`;
	const origin = serve({ "/flow.svg": [svg, "image/svg+xml"] });
	const image = page(await readUrl(`${origin}/flow.svg`));
	expect(image).toMatchObject({
		kind: "image",
		title: "Request flow",
		data: { width: "400", height: "200", viewBox: "0 0 400 200" },
	});
	expect(image.markdown).toBe(
		[
			"# Request flow {#request-flow}",
			`![Request flow](${origin}/flow.svg)`,
			"How a request reaches a server",
			"Client\nLoad\nbalancer\nServer pool\nprimary",
		].join("\n\n"),
	);
});

test("a YAML file whose aliases expand to millions of values keeps only its source", async () => {
	let yaml =
		'a0: &a0 ["lol","lol","lol","lol","lol","lol","lol","lol","lol","lol"]\n';
	for (let level = 1; level <= 6; level++)
		yaml += `a${level}: &a${level} [${Array(10)
			.fill(`*a${level - 1}`)
			.join(",")}]\n`;
	const origin = serve({ "/bomb.yaml": [yaml, "application/yaml"] });
	const bomb = page(await readUrl(`${origin}/bomb.yaml`));
	expect(bomb.data).toBeUndefined();
	expect(bomb.qualityReasons).toEqual([
		"data omitted: expands to more than 500000 values",
	]);
	expect(bomb.markdown).toContain("a6: &a6 [*a5,");
	expect(JSON.stringify(pageJson(bomb)).length).toBeLessThan(10_000);
});

test("control characters never reach the output, where a terminal would run them", async () => {
	const origin = serve({
		"/notes.txt": [
			"Title\n\nred \u001b[31mtext\u001b[0m and a bell\u0007 end.\r\n",
			"text/plain",
		],
	});
	const notes = page(await readUrl(`${origin}/notes.txt`));
	const controls = [...notes.markdown].filter((char) => {
		const code = char.charCodeAt(0);
		return (code < 32 && char !== "\n" && char !== "\t") || code === 127;
	});
	expect(controls).toEqual([]);
	expect(notes.markdown).toContain("red [31mtext[0m and a bell end.");
});
