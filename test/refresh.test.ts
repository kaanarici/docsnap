import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { archive } from "../src/archive/archive.ts";
import { git } from "../src/archive/git.ts";
import { crawl } from "../src/crawl/crawl.ts";
import type { CrawlOptions } from "../src/settings.ts";
import { writeCrawl } from "../src/write/folder.ts";
import { htmlResponse, serve, tempDir } from "./fixtures.ts";

type Reply = () => Response;
type Site = Record<string, Reply>;

const doc =
	(title: string, links: readonly string[] = [], head = ""): Reply =>
	() =>
		htmlResponse(
			`<html><head><title>${title}</title>${head}</head><body><main><h1>${title}</h1><p>${`${title} documentation for agents. `.repeat(8)}</p>${links.map((href) => `<a href="${href}">${href}</a>`).join(" ")}</main></body></html>`,
		);
const status =
	(code: number, body = "error"): Reply =>
	() =>
		new Response(body, { status: code });
const redirect =
	(to: string, code: number): Reply =>
	() =>
		new Response(null, { status: code, headers: { location: to } });
const blank: Reply = () => htmlResponse("<html><body></body></html>");
const shell: Reply = () =>
	htmlResponse(
		'<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
	);

const front = (...names: string[]) =>
	doc(
		"Docs",
		names.map((name) => `/docs/${name}`),
	);

// A site of a front page and the pages a, b, and c, already crawled into a
// folder. refresh crawls it again into the same folder.
async function crawledSite(
	label: string,
	extra: Site = {},
	options: CrawlOptions = {},
) {
	const site: Site = {
		"/robots.txt": () => new Response("User-agent: *\nAllow: /\n"),
		"/docs/": front("a", "b", "c"),
		"/docs/a": doc("Alpha"),
		"/docs/b": doc("Beta"),
		"/docs/c": doc("Gamma"),
		...extra,
	};
	const { origin, requests } = serve((path) => site[path]?.());
	const dir = join(await tempDir(label), "folder");
	const refresh = async (options: CrawlOptions = {}) => {
		requests.length = 0;
		const run = crawl(`${origin}/docs/`, options);
		const folder = await writeCrawl(dir, run);
		return { folder, summary: await run.summary };
	};
	await refresh(options);
	const text = (path: string) => readFile(join(dir, `${path}.md`), "utf8");
	return { site, origin, requests, dir, refresh, text };
}

const nothing = {
	added: [],
	changed: [],
	removed: [],
	moved: [],
	kept: [],
	unlinked: [],
};

describe("a page is removed only when the site shows it is gone", () => {
	test.each([
		["not found", status(404)],
		["gone", status(410)],
	])("%s removes it", async (_, reply) => {
		const { site, refresh, text } = await crawledSite("gone");
		site["/docs/b"] = reply;
		expect((await refresh()).folder).toMatchObject({
			...nothing,
			removed: ["b"],
			unchanged: 3,
		});
		expect(text("b")).rejects.toThrow();
	});

	test.each<[string, Reply]>([
		["a blank page", blank],
		["no bytes", () => htmlResponse("")],
		["an app shell", shell],
		["forbidden", status(403)],
		["a temporary redirect to a login page", redirect("/docs/login", 302)],
		["a redirect off the crawl's scope", redirect("/login", 301)],
	])("%s keeps the last copy and says so", async (_, reply) => {
		const { site, refresh, text } = await crawledSite("unread", {
			"/docs/login": doc("Sign in"),
			"/login": doc("Sign in"),
		});
		site["/docs/b"] = reply;
		const { folder } = await refresh();
		expect(folder).toMatchObject({ removed: [], moved: [], kept: ["b"] });
		expect(await text("b")).toContain("Beta documentation");
		// It is asked for on every run, and its answer settles it.
		expect((await refresh()).folder.kept).toEqual(["b"]);
		site["/docs/b"] = doc("Beta");
		expect((await refresh()).folder).toMatchObject({ kept: [], removed: [] });
		site["/docs/b"] = status(404);
		expect((await refresh()).folder.removed).toEqual(["b"]);
	});

	test("a temporary redirect to a page that is not found keeps it", async () => {
		const { site, refresh } = await crawledSite("maintenance");
		site["/docs/b"] = redirect("/docs/maintenance", 302);
		expect((await refresh()).folder).toMatchObject({
			removed: [],
			kept: ["b"],
		});
	});

	test("a permanent redirect to a page that is not found removes it", async () => {
		const { site, refresh } = await crawledSite("dead-end");
		site["/docs/b"] = redirect("/docs/nowhere", 301);
		expect((await refresh()).folder).toMatchObject({
			removed: ["b"],
			kept: [],
		});
	});

	test("a Markdown page answers for itself, not for its URL without .md", async () => {
		const markdown =
			(body: string): Reply =>
			() =>
				new Response(body, { headers: { "content-type": "text/markdown" } });
		const { site, refresh } = await crawledSite("markdown", {
			"/docs/": front("a", "readme.md"),
			"/docs/readme.md": markdown("# Readme\n\nHow the manual is laid out."),
		});
		site["/docs/readme.md"] = markdown("");
		expect((await refresh()).folder).toMatchObject({
			removed: [],
			kept: ["readme"],
		});
		site["/docs/readme.md"] = status(404);
		expect((await refresh()).folder).toMatchObject({
			removed: ["readme"],
			kept: [],
		});
	});

	test("a site that sends every page to its login page loses none", async () => {
		const { site, refresh, text } = await crawledSite("login", {
			"/docs/login": doc("Sign in"),
		});
		for (const name of ["a", "b", "c"])
			site[`/docs/${name}`] = redirect("/docs/login", 302);
		const { folder } = await refresh();
		expect(folder).toMatchObject({ removed: [], moved: [] });
		expect(folder.kept).toEqual(["a", "b", "c"]);
		expect(await text("a")).toContain("Alpha documentation");
	});

	test("a document that arrives damaged keeps its last copy", async () => {
		const csv = "name,price\nAlpha,1\nBeta,2\n";
		const { site, refresh, text } = await crawledSite("document", {
			"/docs/": front("a", "prices.csv"),
			"/docs/prices.csv": () =>
				new Response(csv, { headers: { "content-type": "text/csv" } }),
		});
		expect(await text("prices.csv")).toContain("Alpha");
		site["/docs/prices.csv"] = () =>
			new Response("", { headers: { "content-type": "text/csv" } });
		expect((await refresh()).folder).toMatchObject({
			removed: [],
			kept: ["prices.csv"],
		});
	});
});

describe("a page the crawl no longer finds is asked for", () => {
	test("one that is still there stays, and is named", async () => {
		const { site, requests, refresh } = await crawledSite("unlinked");
		site["/docs/"] = front("a", "c");
		expect((await refresh()).folder).toMatchObject({
			...nothing,
			changed: ["index"],
			unlinked: ["b"],
			unchanged: 3,
		});
		expect(requests.filter((path) => path === "/docs/b")).toHaveLength(1);
		expect((await refresh()).folder).toMatchObject({
			...nothing,
			unlinked: ["b"],
			unchanged: 4,
		});
	});

	test("one that is not goes", async () => {
		const { site, refresh } = await crawledSite("unlinked-gone");
		site["/docs/"] = front("a", "c");
		delete site["/docs/b"];
		expect((await refresh()).folder).toMatchObject({
			removed: ["b"],
			unlinked: [],
		});
	});

	test("a front page without links costs the folder nothing", async () => {
		const { site, refresh } = await crawledSite("front");
		for (const reply of [doc("Docs"), blank, shell]) {
			site["/docs/"] = reply;
			const { folder } = await refresh();
			expect(folder).toMatchObject({ removed: [], moved: [] });
			expect(folder.unlinked).toEqual(["a", "b", "c"]);
		}
	});

	test("a run that finds every page asks for each once", async () => {
		const { requests, refresh } = await crawledSite("once");
		await refresh();
		for (const path of ["/docs/", "/docs/a", "/docs/b", "/docs/c"])
			expect(requests.filter((asked) => asked === path)).toHaveLength(1);
	});

	test("an incomplete run does not ask, and removes nothing", async () => {
		const { site, requests, refresh } = await crawledSite("incomplete");
		site["/docs/"] = front("a", "c");
		site["/docs/c"] = status(503);
		const { folder } = await refresh();
		expect(folder).toMatchObject({
			complete: false,
			removed: [],
			kept: ["b", "c"],
		});
		expect(requests).not.toContain("/docs/b");
	});

	test("pages the filters now leave out go without being asked for", async () => {
		const { requests, refresh } = await crawledSite("filters");
		const { folder } = await refresh({ exclude: ["/docs/b"] });
		expect(folder).toMatchObject({ removed: ["b"], kept: [] });
		expect(requests).not.toContain("/docs/b");
	});

	test("a page robots.txt now closes is kept without being asked for", async () => {
		const { site, requests, refresh } = await crawledSite("robots");
		site["/robots.txt"] = () =>
			new Response("User-agent: *\nDisallow: /docs/b\n");
		expect((await refresh()).folder).toMatchObject({
			removed: [],
			kept: ["b"],
		});
		expect(requests).not.toContain("/docs/b");
	});
});

describe("a page that moved is reported as moved", () => {
	test.each([
		[301, false],
		[308, false],
		[301, true],
	])("by a %i, with links updated: %p", async (code, relinked) => {
		const { site, refresh, text } = await crawledSite("moved");
		site["/docs/b"] = redirect("/docs/new-b", code);
		site["/docs/new-b"] = doc("Beta");
		if (relinked) site["/docs/"] = front("a", "new-b", "c");
		expect((await refresh()).folder).toMatchObject({
			added: [],
			removed: [],
			kept: [],
			moved: [{ from: "b", to: "new-b" }],
		});
		expect(await text("new-b")).toContain("Beta documentation");
		expect(text("b")).rejects.toThrow();
		expect((await refresh()).folder).toMatchObject({ moved: [], unchanged: 4 });
	});

	test("with new content, it changed too", async () => {
		const { site, refresh } = await crawledSite("moved-changed");
		site["/docs/"] = front("a", "new-b", "c");
		site["/docs/b"] = redirect("/docs/new-b", 301);
		site["/docs/new-b"] = doc("Beta, revised");
		expect((await refresh()).folder).toMatchObject({
			added: [],
			removed: [],
			moved: [{ from: "b", to: "new-b" }],
			changed: ["index", "new-b"],
		});
	});

	test("a temporary redirect counts when it leads to the same content", async () => {
		const { site, refresh } = await crawledSite("moved-temporarily");
		site["/docs/b"] = redirect("/docs/new-b", 307);
		site["/docs/new-b"] = doc("Beta");
		expect((await refresh()).folder.moved).toEqual([
			{ from: "b", to: "new-b" },
		]);
	});

	test("two pages merged into one are both moved to it", async () => {
		const { site, refresh } = await crawledSite("merged");
		site["/docs/a"] = redirect("/docs/c", 301);
		site["/docs/b"] = redirect("/docs/c", 301);
		expect((await refresh()).folder).toMatchObject({
			moved: [
				{ from: "a", to: "c" },
				{ from: "b", to: "c" },
			],
			removed: [],
			added: [],
		});
	});

	test("a page that gains a trailing slash is one page", async () => {
		const { site, refresh, dir } = await crawledSite("slash");
		site["/docs/b"] = redirect("/docs/b/", 301);
		site["/docs/b/"] = doc("Beta");
		expect((await refresh()).folder).toMatchObject({
			added: [],
			removed: [],
			kept: [],
		});
		const index = JSON.parse(await readFile(join(dir, "docsnap.json"), "utf8"));
		expect(index.pages).toHaveLength(4);
	});

	test("onto a page read under another URL, it moved there", async () => {
		const { site, refresh } = await crawledSite("alias");
		site["/docs/"] = front("a", "guide.html", "c");
		site["/docs/guide.html"] = doc("Guide");
		site["/docs/guide"] = doc("Guide");
		site["/docs/b"] = redirect("/docs/guide", 301);
		expect((await refresh()).folder).toMatchObject({
			removed: [],
			moved: [{ from: "b", to: "guide" }],
		});
	});

	test("a text file is not the page of the same name", async () => {
		const { site, refresh, text, dir } = await crawledSite("text-file");
		site["/docs/"] = front("a", "guide", "c");
		site["/docs/guide"] = doc("Guide");
		site["/docs/guide.txt"] = () =>
			new Response("Beta checklist for the release team. ".repeat(8), {
				headers: { "content-type": "text/plain" },
			});
		site["/docs/b"] = redirect("/docs/guide.txt", 301);
		const { moved, removed } = (await refresh()).folder;
		expect(removed).toEqual([]);
		expect(moved).toMatchObject([{ from: "b" }]);
		expect(await text(moved[0]?.to ?? "")).toContain("Beta checklist");
		const index = JSON.parse(await readFile(join(dir, "docsnap.json"), "utf8"));
		expect(index.pages).toHaveLength(5);
	});

	test("a page served without its .html is the same page", async () => {
		const { site, refresh, dir } = await crawledSite("extension", {
			"/docs/": front("a", "b.html", "c"),
			"/docs/b.html": doc("Beta"),
		});
		site["/docs/"] = front("a", "b", "c");
		const { folder } = await refresh();
		expect(folder).toMatchObject({ removed: [], kept: [], unlinked: [] });
		const index = JSON.parse(await readFile(join(dir, "docsnap.json"), "utf8"));
		expect(index.pages).toHaveLength(4);
	});
});

test("a list of pages cut short by the page limit is not complete", async () => {
	const list = (...names: string[]) =>
		`# Docs\n\n${names.map((name) => `- [${name}](/docs/${name})`).join("\n")}\n`;
	const site: Site = {
		"/robots.txt": () => new Response("User-agent: *\nAllow: /\n"),
		"/llms.txt": () => new Response(list("a", "b", "c")),
		"/docs/a": doc("Alpha"),
		"/docs/b": doc("Beta"),
		"/docs/c": doc("Gamma"),
	};
	const { origin } = serve((path) => site[path]?.());
	const summary = async (max: number) => {
		const run = crawl(`${origin}/llms.txt`, { max });
		for await (const _ of run);
		return run.summary;
	};
	expect(await summary(2)).toMatchObject({ pages: 2, complete: false });
	expect(await summary(3)).toMatchObject({ pages: 3, complete: true });
});

test("a run that prefers Markdown leaves no stale URLs to one that does not", async () => {
	const { site, refresh, dir, origin } = await crawledSite(
		"preference",
		{
			"/docs/b.md": () =>
				new Response("# Beta\n\nThe manual's Markdown copy.", {
					headers: { "content-type": "text/markdown" },
				}),
			"/docs/index.md": () =>
				new Response("# Docs\n\n- [b](/docs/b)\n", {
					headers: { "content-type": "text/markdown" },
				}),
		},
		{ preferMarkdown: true },
	);
	site["/docs/"] = front("a", "b.md", "c");
	site["/docs/b"] = status(410);
	await refresh();
	const index = JSON.parse(await readFile(join(dir, "docsnap.json"), "utf8"));
	const urls = index.pages.map(({ url }: { url: string }) => url);
	expect(urls).toContain(`${origin}/docs/b.md`);
	expect(urls).not.toContain(`${origin}/docs/b`);
});

test("an archive's history names moves, and pages it could not read", async () => {
	const site: Site = {
		"/robots.txt": () => new Response("User-agent: *\nAllow: /\n"),
		"/docs/": front("a", "b"),
		"/docs/a": doc("Alpha"),
		"/docs/b": doc("Beta"),
	};
	const { origin } = serve((path) => site[path]?.());
	const repo = join(await tempDir("archive-moves"), "repo");
	await archive(`${origin}/docs/`, { repo });
	site["/docs/"] = front("a", "new-b");
	site["/docs/a"] = blank;
	site["/docs/b"] = redirect("/docs/new-b", 301);
	site["/docs/new-b"] = doc("Beta");
	const second = await archive(`${origin}/docs/`, { repo });
	expect(second.folder).toMatchObject({ removed: [], kept: ["a"] });
	const { stdout } = await git(repo, ["log", "-1", "--format=%B"]);
	expect(stdout).toContain("1 moved, 0 removed");
	expect(stdout).toContain("Moved:\n  b -> new-b");
	expect(stdout).toContain("Kept, not read this time:\n  a");
});
