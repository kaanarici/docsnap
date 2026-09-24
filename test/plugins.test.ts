import { expect, test } from "bun:test";
import { crawlWarnings } from "../src/cli/commands/crawl.ts";
import type { FetchResult, Plugin } from "../src/core/types.ts";
import { crawl } from "../src/crawl/crawl.ts";
import { defaultPlugins, read } from "../src/index.ts";
import { writerside } from "../src/plugins/writerside.ts";
import { pageWarnings } from "../src/read/page.ts";
import { collect, htmlResponse, serve } from "./fixtures.ts";

const prose = (topic: string) =>
	`${topic} is documented on this page for agents that read public docs. `.repeat(
		4,
	);

function site() {
	return serve((path) => {
		if (path === "/shell")
			return htmlResponse(
				'<html><head><title>Shell</title></head><body><div id="app" data-src="/data.json"></div><script src="/app.js"></script></body></html>',
			);
		if (path === "/data.json")
			return Response.json({
				title: "Filled from data",
				body: prose("The data route"),
			});
		if (path === "/special")
			return htmlResponse(
				`<html><head><title>Special page</title></head><body><main><h1>Special</h1><p>${prose("The special page")}</p><a href="/next">Next</a></main></body></html>`,
			);
		if (path === "/plain")
			return htmlResponse(
				`<main><h1>Plain</h1><p>${prose("The plain page")}</p></main>`,
			);
		return undefined;
	});
}

// Fills an app shell from the JSON route its mount names, the way a site
// plugin adapts one kind of site.
const dataRoute: Plugin = {
	name: "data-route",
	async afterFetch(result, context) {
		if (result.document) return undefined;
		const src = result.body.match(/data-src="([^"]+)"/)?.[1];
		if (!src) return undefined;
		const data = await context.fetch(new URL(src, result.finalUrl).href, {
			accept: "application/json",
		});
		if (!data.ok) return undefined;
		const { title, body } = JSON.parse(data.body);
		return {
			...result,
			body: `<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`,
			sourceUrl: data.finalUrl,
		};
	},
};

test("afterFetch replaces a response before extraction", async () => {
	const { origin, requests } = site();
	const page = await read(`${origin}/shell`, {
		plugins: [dataRoute],
		render: "never",
	});
	expect(page).toMatchObject({
		ok: true,
		plugin: "data-route",
		title: "Filled from data",
		sourceUrl: `${origin}/data.json`,
	});
	expect(page.ok && page.markdown).toContain("The data route is documented");
	// The plugin's own fetch does not run plugins again.
	expect(requests).toEqual(["/shell", "/data.json"]);
	// A response the plugin does not recognize is left alone.
	const plain = await read(`${origin}/plain`, { plugins: [dataRoute] });
	expect(plain.ok && plain.plugin).toBeUndefined();
});

test("extract takes over the responses it recognizes and falls through otherwise", async () => {
	const { origin } = site();
	const seen: Array<{ url: string; hasDocument: boolean }> = [];
	const special: Plugin = {
		name: "special",
		async extract({ result, document }) {
			seen.push({ url: result.finalUrl, hasDocument: Boolean(document) });
			if (!result.finalUrl.endsWith("/special")) return undefined;
			return {
				markdown: `# Special\n\nExtracted by the plugin from ${document?.querySelector("h1")?.textContent}.\n\n[Next](/next)`,
				data: { kind: "special", version: 2 },
			};
		},
	};
	const page = await read(`${origin}/special`, { plugins: [special] });
	expect(page).toMatchObject({
		ok: true,
		extractor: "plugin",
		plugin: "special",
		// The page's own title stands in when the plugin gives none.
		title: "Special",
		data: { kind: "special", version: 2 },
		links: [`${origin}/next`],
	});
	expect(page.ok && page.markdown).toContain(
		"Extracted by the plugin from Special.",
	);
	const plain = await read(`${origin}/plain`, { plugins: [special] });
	expect(plain).toMatchObject({ ok: true, title: "Plain" });
	expect(plain.ok && plain.extractor).not.toBe("plugin");
	expect(plain.ok && plain.data).toBeUndefined();
	expect(seen).toEqual([
		{ url: `${origin}/special`, hasDocument: true },
		{ url: `${origin}/plain`, hasDocument: true },
	]);
});

test("the first plugin to act wins, and one that throws is passed over and reported", async () => {
	const { origin } = site();
	const calls: string[] = [];
	const broken: Plugin = {
		name: "broken",
		async afterFetch() {
			calls.push("broken.afterFetch");
			throw new Error("plugin bug");
		},
		async extract() {
			calls.push("broken.extract");
			throw new Error("plugin bug");
		},
	};
	const first: Plugin = {
		name: "first",
		async extract() {
			calls.push("first.extract");
			return { markdown: "# First\n\nThe first plugin extracted this page." };
		},
	};
	const second: Plugin = {
		name: "second",
		async extract() {
			calls.push("second.extract");
			return { markdown: "# Second\n\nNever used." };
		},
	};
	const page = await read(`${origin}/plain`, {
		plugins: [broken, first, second],
	});
	expect(page).toMatchObject({ ok: true, plugin: "first" });
	expect(calls).toEqual([
		"broken.afterFetch",
		"broken.extract",
		"first.extract",
	]);
	expect(page.pluginFailures).toEqual([
		{ plugin: "broken", hook: "afterFetch", error: "plugin bug" },
		{ plugin: "broken", hook: "extract", error: "plugin bug" },
	]);
	const fallback = await read(`${origin}/plain`, { plugins: [broken] });
	expect(fallback).toMatchObject({ ok: true, title: "Plain" });
	expect(fallback.ok && fallback.plugin).toBeUndefined();
	expect(pageWarnings(fallback)).toEqual([
		"Plugin broken failed in afterFetch, so the page was read without it: plugin bug",
		"Plugin broken failed in extract, so the page was read without it: plugin bug",
	]);
});

test("plugin fetches keep the public-network checks", async () => {
	const { origin } = site();
	const fetched: FetchResult[] = [];
	const probe: Plugin = {
		name: "probe",
		async afterFetch(_result, context) {
			fetched.push(await context.fetch("http://127.0.0.2/private"));
			return undefined;
		},
	};
	expect((await read(`${origin}/plain`, { plugins: [probe] })).ok).toBe(true);
	expect(fetched).toEqual([
		expect.objectContaining({ ok: false, failureKind: "unsafe_url" }),
	]);
});

test("a crawl runs plugins on every page it reads", async () => {
	const { origin } = serve((path) => {
		if (path === "/docs/")
			return htmlResponse(
				`<main><h1>Docs</h1><p>${prose("The index")}</p><a href="/docs/shell">Shell</a></main>`,
			);
		if (path === "/docs/shell")
			return htmlResponse(
				'<div id="app" data-src="/docs/data.json"></div><script src="/app.js"></script>',
			);
		if (path === "/docs/data.json")
			return Response.json({ title: "Crawled data", body: prose("Crawl") });
		return undefined;
	});
	const pages = await collect(
		crawl(`${origin}/docs/`, { plugins: [dataRoute], render: "never" }),
	);
	expect(pages).toContainEqual(
		expect.objectContaining({
			ok: true,
			url: `${origin}/docs/shell`,
			plugin: "data-route",
			title: "Crawled data",
		}),
	);
});

test("a crawl counts the pages each plugin threw on", async () => {
	const { origin } = serve((path) => {
		if (path === "/docs/")
			return htmlResponse(
				`<main><h1>Docs</h1><p>${prose("The index")}</p><a href="/docs/guide">Guide</a></main>`,
			);
		if (path === "/docs/guide")
			return htmlResponse(
				`<main><h1>Guide</h1><p>${prose("A guide")}</p></main>`,
			);
		return undefined;
	});
	const flaky: Plugin = {
		name: "flaky",
		async afterFetch(result) {
			if (result.finalUrl.endsWith("/guide")) throw new Error("no guide");
			return undefined;
		},
	};
	const run = crawl(`${origin}/docs/`, { plugins: [flaky] });
	const pages = await collect(run);
	expect(pages).toHaveLength(2);
	const summary = await run.summary;
	expect(summary.pluginFailures).toEqual({ flaky: 1 });
	expect(crawlWarnings(summary)).toContain(
		"Plugin flaky failed on 1 page, which was read without it.",
	);
});

test("the default Writerside plugin fills an app shell from its topic JSON", async () => {
	expect(defaultPlugins).toContain(writerside);
	const { origin, requests } = serve((path) => {
		if (path === "/help/start.html")
			return htmlResponse(
				'<html><head><title>Start</title><script src="https://resources.jetbrains.com/writerside/apidoc/app.js"></script></head><body><div id="root" data-topic="/help/start.json"></div></body></html>',
			);
		if (path === "/help/start.json")
			return Response.json({
				title: "Getting started",
				subtitle: "Everything you need to begin.",
				main: {
					title: "Guides",
					data: [
						{
							title: "Install",
							url: "install.html",
							description: "Set up the tool.",
						},
						{ title: "Configure", url: "configure.html" },
					],
				},
			});
		return undefined;
	});
	const page = await read(`${origin}/help/start.html`, { render: "never" });
	expect(page).toMatchObject({
		ok: true,
		plugin: "writerside",
		title: "Getting started",
		sourceUrl: `${origin}/help/start.json`,
	});
	if (!page.ok) throw new Error(page.error);
	expect(page.markdown).toContain("Everything you need to begin.");
	expect(page.markdown).toContain("Set up the tool.");
	expect(page.links).toEqual(
		expect.arrayContaining([
			`${origin}/help/install.html`,
			`${origin}/help/configure.html`,
		]),
	);
	expect(requests).toEqual(["/help/start.html", "/help/start.json"]);
	// Without plugins the same page is an unreadable shell.
	const bare = await read(`${origin}/help/start.html`, {
		plugins: [],
		render: "never",
	});
	expect(bare).toMatchObject({ ok: false, failureKind: "app_shell" });
});
