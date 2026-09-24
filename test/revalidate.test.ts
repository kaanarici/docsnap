import { describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PageCache } from "../src/core/cache.ts";
import type { ReadResult } from "../src/core/types.ts";
import { crawl } from "../src/crawl/crawl.ts";
import type { CrawlOptions } from "../src/settings.ts";
import { writeFolder } from "../src/write/folder.ts";
import { htmlResponse, serve, tempDir } from "./fixtures.ts";

type Site = Record<string, { html: string; etag?: string; modified?: string }>;

// Serves pages with validators and honors conditional requests, recording
// what each request asked.
function conditionalServer(site: Site) {
	const asked: Array<{
		path: string;
		ifNoneMatch?: string;
		ifModified?: string;
	}> = [];
	const { origin } = serve((path, request) => {
		if (path === "/robots.txt")
			return new Response("User-agent: *\nAllow: /\n");
		const page = site[path];
		if (!page) return undefined;
		const ifNoneMatch = request.headers.get("if-none-match") ?? undefined;
		const ifModified = request.headers.get("if-modified-since") ?? undefined;
		asked.push({
			path,
			...(ifNoneMatch ? { ifNoneMatch } : {}),
			...(ifModified ? { ifModified } : {}),
		});
		const headers: Record<string, string> = {};
		if (page.etag) headers["etag"] = page.etag;
		if (page.modified) headers["last-modified"] = page.modified;
		if (
			(page.etag && ifNoneMatch === page.etag) ||
			(!page.etag && page.modified && ifModified === page.modified)
		)
			return new Response(null, { status: 304, headers });
		return htmlResponse(page.html, { headers });
	});
	return { origin, asked };
}

const doc = (title: string, links: string[] = [], nav: string[] = []) =>
	`<html><body><nav>${nav.map((href) => `<a href="${href}">${href}</a>`).join("")}</nav><main><h1>${title}</h1><p>${`${title} documentation for agents. `.repeat(6)}</p>${links.map((href) => `<a href="${href}">${href}</a>`).join(" ")}</main></body></html>`;

async function crawlInto(dir: string, url: string, options: CrawlOptions = {}) {
	const run = crawl(url, { render: "never", ...options });
	const pages: ReadResult[] = [];
	const { seed, scope } = await run.discovery;
	const folder = await writeFolder(
		dir,
		{
			useCache: (open) => run.useCache(open),
			async *[Symbol.asyncIterator]() {
				for await (const page of run) {
					pages.push(page);
					yield page;
				}
			},
		},
		{
			seedUrl: seed,
			scope,
			complete: async () => (await run.summary).complete,
		},
	);
	return { folder, pages, summary: await run.summary };
}

// A cache that holds nothing.
const fakeCache = (): PageCache => ({
	validators: () => undefined,
	revalidated: async () => undefined,
	identical: async () => undefined,
	store: async () => {},
});

// A page as a reader sees it, without what differs between runs.
const stable = (page: ReadResult) => {
	const { fetchedAt: _, ...rest } = page;
	return rest;
};

describe("revalidating a folder's pages", () => {
	test("a second crawl asks each page's server and reuses what did not change", async () => {
		const { origin, asked } = conditionalServer({
			"/docs/": { html: doc("Docs", ["/docs/a", "/docs/b"]), etag: '"s1"' },
			"/docs/a": { html: doc("Alpha", ["/docs/b"]), etag: '"a1"' },
			"/docs/b": { html: doc("Beta"), etag: 'W/"b1"' },
		});
		const dir = join(await tempDir("revalidate"), "folder");
		const first = await crawlInto(dir, `${origin}/docs/`);
		expect(first.summary).toMatchObject({ pages: 3, reused: 0 });
		expect(asked.every((request) => !request.ifNoneMatch)).toBe(true);
		asked.length = 0;

		const second = await crawlInto(dir, `${origin}/docs/`);
		// Discovery reads the seed itself, and its bytes have not changed.
		expect(second.summary).toMatchObject({
			pages: 3,
			reused: 3,
			complete: true,
		});
		expect(second.folder).toMatchObject({
			added: [],
			changed: [],
			unchanged: 3,
		});
		// Every other page is a conditional request with the validators its
		// server sent.
		expect(asked.filter((request) => request.path !== "/docs/")).toEqual([
			{ path: "/docs/a", ifNoneMatch: '"a1"' },
			{ path: "/docs/b", ifNoneMatch: 'W/"b1"' },
		]);
		// A reused page is the page a full read makes.
		const byUrl = (pages: ReadResult[]) =>
			pages.map(stable).sort((a, b) => a.url.localeCompare(b.url));
		expect(byUrl(second.pages)).toEqual(byUrl(first.pages));
	});

	test("a changed page is read again, and Last-Modified works as a validator", async () => {
		const site: Site = {
			"/docs/": { html: doc("Docs", ["/docs/a", "/docs/b"]) },
			"/docs/a": {
				html: doc("Alpha"),
				modified: "Wed, 01 Jan 2025 00:00:00 GMT",
			},
			"/docs/b": { html: doc("Beta"), etag: '"b1"' },
		};
		const { origin, asked } = conditionalServer(site);
		const dir = join(await tempDir("revalidate-changed"), "folder");
		await crawlInto(dir, `${origin}/docs/`);
		site["/docs/b"] = { html: doc("Beta, revised"), etag: '"b2"' };
		asked.length = 0;
		const second = await crawlInto(dir, `${origin}/docs/`);
		expect(asked).toContainEqual({
			path: "/docs/a",
			ifModified: "Wed, 01 Jan 2025 00:00:00 GMT",
		});
		expect(second.summary).toMatchObject({ pages: 3, reused: 2 });
		expect(second.folder).toMatchObject({ changed: ["b"], unchanged: 2 });
		expect(await readFile(join(dir, "b.md"), "utf8")).toContain(
			"Beta, revised",
		);
		// The next run asks with the validators the new response sent.
		asked.length = 0;
		await crawlInto(dir, `${origin}/docs/`);
		expect(asked).toContainEqual({ path: "/docs/b", ifNoneMatch: '"b2"' });
	});

	test("a reused page's rel=next still leads the crawl", async () => {
		// The last page is linked only as the next page of one that will not
		// change, so only the cache can lead to it again.
		const { origin } = conditionalServer({
			"/docs/": { html: doc("Docs", ["/docs/a"]), etag: '"s"' },
			"/docs/a": {
				html: doc("Alpha").replace(
					"<html>",
					'<html><head><link rel="next" href="/docs/last"></head>',
				),
				etag: '"a"',
			},
			"/docs/last": { html: doc("Last"), etag: '"l"' },
		});
		const dir = join(await tempDir("revalidate-next"), "folder");
		await crawlInto(dir, `${origin}/docs/`);
		const second = await crawlInto(dir, `${origin}/docs/`);
		expect(second.summary).toMatchObject({
			pages: 3,
			reused: 3,
			complete: true,
		});
		expect(second.folder).toMatchObject({ removed: [], unchanged: 3 });
	});

	test("pages extracted another way, or damaged in the cache, are read in full", async () => {
		const { origin, asked } = conditionalServer({
			"/docs/": { html: doc("Docs", ["/docs/a", "/docs/b"]), etag: '"s"' },
			"/docs/a": { html: doc("Alpha"), etag: '"a"' },
			"/docs/b": { html: doc("Beta"), etag: '"b"' },
		});
		const dir = join(await tempDir("revalidate-invalid"), "folder");
		await crawlInto(dir, `${origin}/docs/`);
		// Another OCR setting could change what a page yields.
		asked.length = 0;
		const other = await crawlInto(dir, `${origin}/docs/`, { ocr: false });
		expect(other.summary).toMatchObject({ pages: 3, reused: 0 });
		expect(asked.some((request) => request.ifNoneMatch)).toBe(false);
		// A record that no longer matches its hash is fetched again.
		const cache = join(dir, ".docsnap", "cache");
		for (const file of await readdir(cache))
			await writeFile(join(cache, file), "not a record");
		asked.length = 0;
		const damaged = await crawlInto(dir, `${origin}/docs/`, { ocr: false });
		expect(damaged.summary).toMatchObject({ pages: 3, reused: 0 });
		expect(damaged.folder).toMatchObject({ changed: [], unchanged: 3 });
		expect(asked.filter((request) => request.path === "/docs/a")).toEqual([
			{ path: "/docs/a", ifNoneMatch: '"a"' },
			{ path: "/docs/a" },
		]);
	});

	test("a removed page's record goes with it", async () => {
		const site: Site = {
			"/docs/": { html: doc("Docs", ["/docs/a", "/docs/b"]), etag: '"s"' },
			"/docs/a": { html: doc("Alpha"), etag: '"a"' },
			"/docs/b": { html: doc("Beta"), etag: '"b"' },
		};
		const { origin } = conditionalServer(site);
		const dir = join(await tempDir("revalidate-removed"), "folder");
		await crawlInto(dir, `${origin}/docs/`);
		const cache = join(dir, ".docsnap", "cache");
		expect(await readdir(cache)).toHaveLength(3);
		site["/docs/"] = { html: doc("Docs", ["/docs/a"]), etag: '"s2"' };
		delete site["/docs/b"];
		const second = await crawlInto(dir, `${origin}/docs/`);
		expect(second.folder).toMatchObject({ removed: ["b"] });
		expect(await readdir(cache)).toHaveLength(2);
	});

	test("a page without validators is reused when its server sends the same bytes", async () => {
		const site: Site = {
			"/docs/": { html: doc("Docs", ["/docs/a", "/docs/b"]) },
			"/docs/a": { html: doc("Alpha") },
			"/docs/b": { html: doc("Beta") },
		};
		const { origin, asked } = conditionalServer(site);
		const dir = join(await tempDir("revalidate-identical"), "folder");
		const first = await crawlInto(dir, `${origin}/docs/`);
		site["/docs/b"] = { html: doc("Beta, revised") };
		const second = await crawlInto(dir, `${origin}/docs/`);
		expect(asked.some((request) => request.ifNoneMatch)).toBe(false);
		expect(second.summary).toMatchObject({ pages: 3, reused: 2 });
		expect(second.folder).toMatchObject({ changed: ["b"], unchanged: 2 });
		const byUrl = (pages: ReadResult[]) =>
			pages
				.filter((page) => !page.url.endsWith("/b"))
				.map(stable)
				.sort((a, b) => a.url.localeCompare(b.url));
		expect(byUrl(second.pages)).toEqual(byUrl(first.pages));
	});

	test("a crawl takes its cache only before it starts", async () => {
		const { origin } = conditionalServer({
			"/docs/": { html: doc("Docs"), etag: '"s"' },
		});
		const run = crawl(`${origin}/docs/`, { render: "never" });
		const pages = run[Symbol.asyncIterator]();
		await pages.next();
		expect(() => run.useCache(async () => fakeCache())).toThrow(
			"before iterating",
		);
		await pages.return?.(undefined);
	});
});
