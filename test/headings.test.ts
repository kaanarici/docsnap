import { expect, onTestFinished, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import {
	markdownImages,
	markdownReferenceDefinitions,
} from "../src/core/markdown.ts";
import type { Page } from "../src/core/types.ts";
import { crawl } from "../src/crawl/crawl.ts";
import {
	annotateHeadings,
	estimateTokens,
	headingIdFor,
	sectionMarkdown,
	sectionsOf,
	slugify,
} from "../src/extract/headings.ts";
import { extractPage } from "../src/extract/page.ts";
import { writeFolder } from "../src/write/folder.ts";
import { allowTestOrigin, okFetch, tempDir } from "./fixtures.ts";

test("slugs headings the way Markdown renderers do", () => {
	expect(slugify("Hello, World!")).toBe("hello-world");
	expect(slugify("`useState` hook")).toBe("usestate-hook");
	expect(slugify("[Link](https://x.test) text")).toBe("link-text");
	expect(slugify("Café menu")).toBe("café-menu");
	expect(slugify("Usage {#custom}")).toBe("usage");
});

test("annotates headings outside code fences with unique ids", () => {
	const markdown = [
		"# Title",
		"",
		"## Usage",
		"",
		"```",
		"# not a heading",
		"```",
		"",
		"## Usage",
		"",
		"### Custom {#my-id}",
	].join("\n");
	expect(annotateHeadings(markdown)).toBe(
		[
			"# Title {#title}",
			"",
			"## Usage {#usage}",
			"",
			"```",
			"# not a heading",
			"```",
			"",
			"## Usage {#usage-2}",
			"",
			"### Custom {#my-id}",
		].join("\n"),
	);
	expect(
		annotateHeadings(
			"## API Reference",
			new Map([["api reference", "api-ref"]]),
		),
	).toBe("## API Reference {#api-ref}");
});

test("splits pages into sections with token estimates", () => {
	const sections = sectionsOf(
		"Intro text before any heading.\n\n# Title {#title}\n\nSome words here.\n\n## Usage {#usage}\n\n```js\nconst x = 1;\n```\n",
	);
	expect(
		sections.map(({ heading, id, level }) => [heading, id, level]),
	).toEqual([
		["", "", 0],
		["Title", "title", 1],
		["Usage", "usage", 2],
	]);
	expect(sections.every((section) => section.tokens > 0)).toBe(true);
	expect(estimateTokens("Hello world.")).toBe(3);
	expect(estimateTokens("configuration")).toBe(3);
	expect(estimateTokens("a.b(c)")).toBe(6);
});

test("heading collisions preserve explicit ids and source-order suffixes", () => {
	const ids = [
		"usage",
		"usage-2",
		"usage",
		"usage-3",
		"usage",
		"usage-2",
		"usage",
	];
	const markdown = ids.map((id) => `## Parameters {#${id}}`).join("\n");
	expect(sectionsOf(annotateHeadings(markdown)).map(({ id }) => id)).toEqual([
		"usage",
		"usage-2",
		"usage-3",
		"usage-3-2",
		"usage-4",
		"usage-2-2",
		"usage-5",
	]);
});

test("section reads preserve source reference precedence and literal code", () => {
	const markdown =
		"# First\n\n[Fig One]: ./correct.svg\n\n[^rule]: The original exception.\n\n# Second\n\n![Diagram][fig one] and text[^rule].\n\n```md\n[fig one]: ./wrong.svg\n```\n\n[fig one]: ./wrong.svg\n\n[^rule]: A conflicting exception.\n";
	const selected = sectionMarkdown(markdown, "second")!;
	expect(selected).toStartWith("# Second");
	expect(selected).toContain("```md\n[fig one]: ./wrong.svg\n```");
	expect(markdownImages(selected)).toEqual(markdownImages(markdown));
	expect(markdownImages(selected)).toEqual([
		{ url: "./correct.svg", alt: "Diagram" },
	]);
	expect(
		markdownReferenceDefinitions(selected).map((definition) => definition.text),
	).toEqual(
		markdownReferenceDefinitions(markdown).map((definition) => definition.text),
	);
});

test("takes heading ids from the element, its anchor, or its section", () => {
	const { document } = parseHTML(
		`<section id="chainmap-objects"><h2>ChainMap objects<a class="headerlink" href="#chainmap-objects">¶</a></h2></section><h3 id="own">Own</h3><h4><a href="#linked">Linked</a></h4><div id="wrapper"><h5>Wrapped</h5></div><h6>Plain</h6>`,
	);
	const ids = [...document.querySelectorAll("h2,h3,h4,h5,h6")].map((heading) =>
		headingIdFor(heading),
	);
	expect(ids).toEqual([
		"chainmap-objects",
		"own",
		"linked",
		"wrapper",
		undefined,
	]);
});

test("writes source ids from structured and article extraction", async () => {
	const prose =
		"Container datatypes offer alternatives to the general purpose built-in containers. ".repeat(
			6,
		);
	const { record: docs } = await extractPage({
		source: "seed",
		wasSeed: true,
		result: okFetch(
			"https://docs.example.com/library/collections.html",
			`<html><head><meta name="generator" content="Sphinx 7.0"><title>collections</title></head><body><div class="body"><section id="module-collections"><h1>collections — Container datatypes</h1><p>${prose}</p><section id="chainmap-objects"><h2>ChainMap objects<a class="headerlink" href="#chainmap-objects">¶</a></h2><p>A <a href="#collections.ChainMap">ChainMap</a> groups mappings.</p><dl class="py class"><dt id="collections.ChainMap">class collections.ChainMap(maps)</dt><dd><p>Groups multiple dicts together to create a single view.</p></dd></dl></section></section></div></body></html>`,
		),
	});
	if (!docs.ok) throw new Error(docs.error);
	expect(docs.title).toBe("collections — Container datatypes");
	expect(docs.markdown).toContain(
		"# collections — Container datatypes {#module-collections}",
	);
	expect(docs.markdown).toContain("## ChainMap objects {#chainmap-objects}");
	expect(docs.markdown).toContain(
		"**class collections.ChainMap(maps)** {#collections.ChainMap}",
	);
	expect(docs.markdown).toContain("[ChainMap](#collections.ChainMap)");

	const { record: article } = await extractPage({
		source: "seed",
		wasSeed: true,
		result: okFetch(
			"https://blog.example.com/hashing",
			`<html><head><title>Why hashing matters</title></head><body><article><h1>Why hashing matters</h1><p>${"Hash-verified documentation lets agents trust a local corpus after a capture run. ".repeat(4)}</p><h2 id="drift-detection">Drift detection</h2><p>${"Each page records a content hash so later refreshes can detect drift without rereading every file. ".repeat(4)}</p></article></body></html>`,
		),
	});
	if (!article.ok) throw new Error(article.error);
	expect(article.extractor).toBe("html");
	expect(article.markdown).toContain("## Drift detection {#drift-detection}");
});

test("keeps empty label anchors so cross-references resolve", async () => {
	const { record } = await extractPage({
		source: "seed",
		wasSeed: true,
		result: okFetch(
			"https://docs.example.com/reference/compound.html",
			`<html><head><meta name="generator" content="Sphinx 7.0"></head><body><div class="body"><section id="compound-statements"><span id="module-compound"></span><h1>Compound statements</h1><p>${"Compound statements contain groups of other statements. ".repeat(6)}</p><span id="with"></span><section id="the-with-statement"><h2>The with statement<a class="headerlink" href="#the-with-statement">¶</a></h2><p>${"The with statement wraps a block with a context manager. ".repeat(4)}</p></section></section></div></body></html>`,
		),
	});
	if (!record.ok) throw new Error(record.error);
	expect(record.markdown).toContain('<a id="module-compound"></a>');
	expect(record.markdown).toContain('<a id="with"></a>');
	expect(record.markdown).toContain(
		"## The with statement {#the-with-statement}",
	);
});

test("fragment links between crawled pages name ids the written target keeps", async () => {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /\n");
			const html = (body: string) =>
				new Response(
					`<html><head><meta name="generator" content="Sphinx 7.0"></head><body><div class="body">${body}</div></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			if (path === "/docs/")
				return html(
					`<section id="index"><h1>Index</h1><p>${"Start with the containers chapter. ".repeat(8)}</p><p>See <a href="/docs/collections#chainmap-objects">ChainMap objects</a> and <a href="/docs/collections#collections.Counter">Counter</a>.</p></section>`,
				);
			if (path === "/docs/collections")
				return html(
					`<section id="collections"><h1>Collections</h1><p>${"Specialized container datatypes. ".repeat(8)}</p><section id="chainmap-objects"><h2>ChainMap objects</h2><p>${"A ChainMap groups multiple dicts. ".repeat(4)}</p></section><dl><dt id="collections.Counter">class collections.Counter</dt><dd><p>Counts hashable objects.</p></dd></dl></section>`,
				);
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	const outDir = join(await tempDir("fragments"), "folder");
	const run = crawl(`${origin}/docs/`, { render: "never" });
	const pages: Page[] = [];
	const { seed, scope } = await run.discovery;
	const folder = await writeFolder(
		outDir,
		async function* (cache) {
			for await (const page of run.pages({ cache })) {
				if (page.ok) pages.push(page);
				yield page;
			}
		},
		{
			seedUrl: seed,
			scope,
			complete: async () => (await run.summary).complete,
		},
	);
	expect(folder).toMatchObject({ pages: 2, complete: true });
	const index = await readFile(`${outDir}/index.md`, "utf8");
	const target = await readFile(`${outDir}/collections.md`, "utf8");
	// A link to another page in the folder points at its Markdown file, and
	// the id it names is one the file keeps.
	expect(index).toContain("(collections.md#chainmap-objects)");
	expect(index).toContain("(collections.md#collections.Counter)");
	const home = pages.find((page) => page.url === `${origin}/docs/`);
	expect(home?.links).toContain(`${origin}/docs/collections`);
	expect(target).toContain("{#chainmap-objects}");
	expect(target).toContain("{#collections.Counter}");
	const collections = pages.find((page) => page.url.endsWith("/collections"));
	expect(collections?.sections.map((section) => section.id)).toEqual([
		"collections",
		"chainmap-objects",
	]);
});

test("drops permalink glyphs but keeps the ids they name", async () => {
	const prose = "The file system module reads and writes files. ".repeat(6);
	const page = async (fragment?: string) => {
		const { record } = await extractPage(
			{
				source: "seed",
				wasSeed: true,
				result: okFetch(
					"https://docs.example.com/api/fs.html",
					`<html><head><meta name="generator" content="Sphinx 7.0"></head><body><main><div id="s-overview"><span id="overview"></span><h2>Overview<a class="headerlink" href="#overview">¶</a></h2><p>${prose}</p></div><h2>File system<span><a id="legacy"></a></span><a class="mark" id="file-system" href="#file-system">#</a></h2><p>${prose}</p><dl><dt id="opt-temp"><code>TEMPORARY</code> <a href="#opt-temp">#</a></dt><dd>Creates a temporary table.</dd></dl><p>Returns <a href="#vec">Vec&lt;T&gt;</a> -&gt; a list, never &lt;script&gt;.</p></main></body></html>`,
				),
			},
			fragment === undefined ? undefined : { fragment },
		);
		return record;
	};
	const record = await page();
	if (!record.ok) throw new Error(record.error);
	expect(record.markdown).toContain("## File system {#file-system}");
	expect(record.markdown).toContain("## Overview {#overview}");
	expect(record.markdown).toContain("**`TEMPORARY`** {#opt-temp}");
	expect(record.markdown).not.toMatch(/\[[#¶]\]/);
	expect(record.markdown).toContain(
		"[Vec\\<T>](#vec) -> a list, never \\<script>.",
	);
	const selected = await page("file-system");
	if (!selected.ok) throw new Error(selected.error);
	expect(selected.selection?.kind).toBe("heading");
	expect(selected.markdown).toContain("## File system {#file-system}");
	expect(selected.markdown).not.toContain("[#]");
});
