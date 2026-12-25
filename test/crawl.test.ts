import { describe, expect, onTestFinished, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Plugin, PluginPage, ReadResult } from "../src/core/types.ts";
import { type CrawlRun, crawl } from "../src/crawl/crawl.ts";
import { map } from "../src/index.ts";
import type { CrawlOptions } from "../src/settings.ts";
import { type FolderSummary, writeCrawl } from "../src/write/folder.ts";
import { documentFixtures } from "./document-binaries.ts";
import {
	collect,
	docPage,
	htmlResponse,
	linksTo,
	markdownResponse,
	serve,
	tempDir,
} from "./fixtures.ts";

const robotsOpen = () => new Response("User-agent: *\nAllow: /\n");

async function crawled(url: string, options: CrawlOptions = {}) {
	const run = crawl(url, { render: "never", ...options });
	const pages = await collect(run);
	return { pages, summary: await run.summary };
}

const paths = (pages: ReadResult[]) =>
	pages.map((page) => new URL(page.url).pathname).sort();

// Crawls into a folder the way the CLI and archive do.
async function crawlInto(
	dir: string,
	url: string,
	options: CrawlOptions = {},
): Promise<{ run: CrawlRun; folder: FolderSummary }> {
	const run = crawl(url, { render: "never", ...options });
	return { run, folder: await writeCrawl(dir, run) };
}

describe("crawl", () => {
	test("reads everything under the seed's scope and reports a complete crawl", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return docPage("Docs", linksTo("/docs/a", "/blog/"));
			if (path === "/docs/a") return docPage("A", linksTo("/docs/b"));
			if (path === "/docs/b") return docPage("B", linksTo("/docs/", "/docs/a"));
			if (path === "/blog/") return docPage("Blog");
			return undefined;
		});
		const run = crawl(`${origin}/docs/`, { render: "never" });
		expect(await run.discovery).toEqual({
			seed: `${origin}/docs/`,
			scope: "/docs/",
		});
		const pages = await collect(run);
		expect(paths(pages)).toEqual(["/docs/", "/docs/a", "/docs/b"]);
		expect(pages.every((page) => page.ok && page.contentTrust)).toBe(true);
		expect(pages.find((page) => page.url === `${origin}/docs/`)).toMatchObject({
			source: "seed",
			wasSeed: true,
		});
		expect(await run.summary).toEqual({
			seedUrl: `${origin}/docs/`,
			scope: "/docs/",
			pages: 3,
			reused: 0,
			failed: 0,
			duplicates: 0,
			byFailureKind: {},
			complete: true,
			maxReached: false,
			discoveryTruncated: false,
		});
	});

	test("reads the PDFs under the scope and lists images without reading them", async () => {
		const pdf = documentFixtures.find((fixture) => fixture.name === "PDF")!;
		const { origin, requests } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return htmlResponse(
					`<main><h1>Docs</h1><p>${"The product documentation home. ".repeat(8)}</p><img src="/docs/flow.png" alt="Request flow"><p>${linksTo("/docs/spec.pdf", "/docs/flow.png")}</p></main>`,
				);
			if (path === "/docs/spec.pdf")
				return new Response(pdf.bytes.slice(), {
					headers: { "content-type": pdf.mediaType },
				});
			return undefined;
		});
		const { pages, summary } = await crawled(`${origin}/docs/`);
		expect(paths(pages)).toEqual(["/docs/", "/docs/spec.pdf"]);
		expect(summary.complete).toBe(true);
		const page = (path: string) =>
			pages.find((found) => found.url === `${origin}${path}`);
		expect(page("/docs/spec.pdf")).toMatchObject({ ok: true, kind: "binary" });
		expect(page("/docs/")).toMatchObject({
			images: [{ url: `${origin}/docs/flow.png`, alt: "Request flow" }],
		});
		expect(requests).not.toContain("/docs/flow.png");
	});

	test("takes the union of llms.txt, sitemap, and links", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/llms.txt")
				return markdownResponse("# Docs\n\n- [From llms](/docs/llms-page)\n");
			if (path === "/sitemap.xml")
				return new Response(
					`<urlset><url><loc>${origin}/docs/sitemap-page</loc></url></urlset>`,
					{ headers: { "content-type": "application/xml" } },
				);
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/linked"));
			if (path === "/docs/linked")
				return docPage("Linked", linksTo("/docs/deep"));
			if (/^\/docs\/(?:llms-page|sitemap-page|deep)$/.test(path))
				return docPage(path);
			return undefined;
		});
		const { pages, summary } = await crawled(`${origin}/docs/`);
		expect(paths(pages)).toEqual([
			"/docs/",
			"/docs/deep",
			"/docs/linked",
			"/docs/llms-page",
			"/docs/sitemap-page",
		]);
		expect(
			Object.fromEntries(
				pages.map((page) => [new URL(page.url).pathname, page.source]),
			),
		).toMatchObject({
			"/docs/": "seed",
			"/docs/llms-page": "llms",
			"/docs/sitemap-page": "sitemap",
			"/docs/linked": "crawl",
			"/docs/deep": "crawl",
		});
		expect(summary).toMatchObject({ pages: 5, complete: true });
	});

	test("reads a page listed as .md and linked as HTML once", async () => {
		const { origin, requests } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/llms.txt")
				return markdownResponse("# Docs\n\n- [Guide](/docs/guide.md)\n");
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/guide"));
			if (path === "/docs/guide.md")
				return markdownResponse("# Guide\n\nThe guide as Markdown.");
			if (path === "/docs/guide") return docPage("Guide as HTML");
			return undefined;
		});
		const { pages, summary } = await crawled(`${origin}/docs/`);
		expect(pages).toHaveLength(2);
		expect(
			requests.filter(
				(path) => path === "/docs/guide" || path === "/docs/guide.md",
			),
		).toHaveLength(1);
		expect(summary).toMatchObject({ pages: 2, complete: true });
	});

	test("drops a URL that reaches an already-read page as a duplicate", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return docPage("Docs", linksTo("/docs/new", "/docs/old", "/docs/home"));
			if (path === "/docs/old")
				return Response.redirect(`${origin}/docs/new`, 301);
			if (path === "/docs/home")
				return Response.redirect(`${origin}/docs/`, 302);
			if (path === "/docs/new") return docPage("New");
			return undefined;
		});
		const { pages, summary } = await crawled(`${origin}/docs/`, {
			concurrency: 1,
		});
		expect(pages.map((page) => page.finalUrl).sort()).toEqual([
			`${origin}/docs/`,
			`${origin}/docs/new`,
		]);
		// The explicit seed keeps its identity over a page that redirects to it.
		expect(
			pages.find((page) => page.finalUrl === `${origin}/docs/`),
		).toMatchObject({
			url: `${origin}/docs/`,
			wasSeed: true,
		});
		expect(summary).toMatchObject({ pages: 2, duplicates: 2, complete: true });
	});

	test.each(["/manual/5.4", "/manual/5.4/"])(
		"stays under %s, wherever its page links",
		async (seed) => {
			const elsewhere = Array.from({ length: 9 }, (_, n) => `/news/${n}`);
			const { origin, requests } = serve((path) => {
				if (path === "/robots.txt") return robotsOpen();
				if (path.replace(/\/$/, "") === "/manual/5.4")
					return docPage("Manual", linksTo("/manual/5.4/api", ...elsewhere));
				return docPage(path);
			});
			const run = crawl(`${origin}${seed}`);
			for await (const _ of run);
			expect(await run.summary).toMatchObject({ pages: 2, complete: true });
			expect(requests.filter((path) => path.startsWith("/news/"))).toEqual([]);
		},
	);

	test("reads a redirected seed and scopes the crawl to where it landed", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/start") return Response.redirect(`${origin}/docs/`, 301);
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/a"));
			if (path === "/docs/a") return docPage("A");
			return undefined;
		});
		const run = crawl(`${origin}/start`, { render: "never" });
		expect(await run.discovery).toEqual({
			seed: `${origin}/docs/`,
			scope: "/docs/",
		});
		const pages = await collect(run);
		expect(pages.find((page) => page.wasSeed)).toMatchObject({
			ok: true,
			url: `${origin}/start`,
			finalUrl: `${origin}/docs/`,
		});
		expect(await run.summary).toMatchObject({ pages: 2, complete: true });
	});

	test("yields the same pages however responses are timed", async () => {
		const total = 30;
		// Each run answers its pages in a different order: the second run
		// delays the pages the first answered fastest.
		let delay = (path: string) => path.length % 20;
		const { origin } = serve(async (path) => {
			if (path === "/robots.txt") return robotsOpen();
			await Bun.sleep(delay(path));
			if (path === "/docs/")
				return docPage(
					"Docs",
					linksTo(
						...Array.from({ length: total }, (_, i) => `/docs/page-${i}`),
					),
				);
			const index = Number(
				path.match(/^\/docs\/page-(\d+)$/)?.[1] ?? Number.NaN,
			);
			if (Number.isNaN(index)) return undefined;
			return docPage(
				`Page ${index}`,
				linksTo(`/docs/page-${(index + 7) % total}`),
			);
		});
		const first = join(await tempDir("crawl-timing-a"), "folder");
		const second = join(await tempDir("crawl-timing-b"), "folder");
		const options = { max: 8, concurrency: 4 };
		const a = await crawlInto(first, `${origin}/docs/`, options);
		delay = (path) => 19 - (path.length % 20);
		const b = await crawlInto(second, `${origin}/docs/`, options);
		expect(a.folder.pages).toBe(8);
		expect(b.folder.pages).toBe(8);
		const index = (dir: string) => readFile(join(dir, "docsnap.json"), "utf8");
		expect(await index(second)).toBe(await index(first));
		// A rerun into the same folder finds nothing to rewrite.
		const before = await index(first);
		const rerun = await crawlInto(first, `${origin}/docs/`, options);
		expect(rerun.folder).toMatchObject({
			pages: 8,
			added: [],
			changed: [],
			unchanged: 8,
		});
		expect(await index(first)).toBe(before);
	});

	test("fetches each page once and keeps every fetch slot busy", async () => {
		const counts = new Map<string, number>();
		const slow = Promise.withResolvers<void>();
		let overtaken = false;
		const { origin } = serve(async (path) => {
			counts.set(path, (counts.get(path) ?? 0) + 1);
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return docPage(
					"Docs",
					linksTo(...Array.from({ length: 15 }, (_, i) => `/docs/${i}`)),
				);
			// One slow page must not hold up the other slot.
			if (path === "/docs/0") await slow.promise;
			if (path === "/docs/4") {
				overtaken = true;
				slow.resolve();
			}
			if (/^\/docs\/\d+$/.test(path)) return docPage(path);
			return undefined;
		});
		onTestFinished(() => slow.resolve());
		const watchdog = setTimeout(() => slow.resolve(), 2_000);
		try {
			const { pages, summary } = await crawled(`${origin}/docs/`, {
				concurrency: 2,
			});
			expect(overtaken).toBe(true);
			expect(pages).toHaveLength(16);
			expect(summary).toMatchObject({ pages: 16, complete: true });
		} finally {
			clearTimeout(watchdog);
		}
		for (let i = 0; i < 15; i++) expect(counts.get(`/docs/${i}`)).toBe(1);
		expect(counts.get("/docs/")).toBe(1);
	});

	test("stops at the page limit, not counting failures toward it", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return docPage(
					"Docs",
					linksTo(
						"/docs/gone-1",
						"/docs/gone-2",
						"/docs/a",
						"/docs/b",
						"/docs/c",
						"/docs/d",
					),
				);
			if (/^\/docs\/[a-d]$/.test(path)) return docPage(path);
			return undefined;
		});
		const { pages, summary } = await crawled(`${origin}/docs/`, {
			max: 3,
			concurrency: 1,
		});
		expect(pages.filter((page) => page.ok)).toHaveLength(3);
		expect(summary).toMatchObject({
			pages: 3,
			maxReached: true,
			complete: false,
		});
	});

	test("a crawl that reads every page within its limit is complete", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/a"));
			if (path === "/docs/a") return docPage("A");
			return undefined;
		});
		expect(
			(await crawled(`${origin}/docs/`, { max: 2 })).summary,
		).toMatchObject({ pages: 2, maxReached: false, complete: true });
		expect(
			(await crawled(`${origin}/docs/`, { max: 1 })).summary,
		).toMatchObject({ pages: 1, maxReached: true, complete: false });
	});

	test("a missing page does not make a crawl incomplete; a server error does", async () => {
		let failing = false;
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return docPage("Docs", linksTo("/docs/a", "/docs/gone"));
			if (path === "/docs/a")
				return failing
					? new Response("unavailable", {
							status: 503,
							headers: { "retry-after": "0" },
						})
					: docPage("A");
			return undefined;
		});
		const found = await crawled(`${origin}/docs/`);
		expect(found.summary).toMatchObject({
			pages: 2,
			failed: 1,
			byFailureKind: { not_found: 1 },
			complete: true,
		});
		failing = true;
		const outage = await crawled(`${origin}/docs/`);
		expect(outage.pages).toContainEqual(
			expect.objectContaining({ ok: false, status: 503, failureKind: "http" }),
		);
		expect(outage.summary).toMatchObject({
			pages: 1,
			failed: 2,
			byFailureKind: { not_found: 1, http: 1 },
			complete: false,
		});
	});

	test("stops requesting an origin once it rate-limits the crawl", async () => {
		for (const concurrency of [2, 16]) {
			const limited = new Set<string>();
			const { origin } = serve((path) => {
				if (path === "/robots.txt") return robotsOpen();
				if (path === "/docs/")
					return docPage(
						"Docs",
						linksTo(...Array.from({ length: 30 }, (_, i) => `/docs/p${i}`)),
					);
				if (/^\/docs\/p\d+$/.test(path)) {
					limited.add(path);
					return new Response("slow down", {
						status: 429,
						headers: { "retry-after": "0" },
					});
				}
				return undefined;
			});
			const { summary } = await crawled(`${origin}/docs/`, { concurrency });
			// Only requests already in flight when the first 429 came back.
			expect(limited.size).toBeLessThanOrEqual(Math.min(concurrency, 8));
			expect(summary).toMatchObject({
				pages: 1,
				failed: limited.size,
				rateLimited: { retryAt: expect.any(String) },
				complete: false,
			});
		}
	});

	test("a page that fails to extract still leads the crawl to its links", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/hub"));
			if (path === "/docs/hub") return docPage("Hub", linksTo("/docs/a"));
			if (path === "/docs/a") return docPage("A");
			return undefined;
		});
		// A plugin page without Markdown breaks the hub's extraction after
		// discovery has read the hub.
		const broken: Plugin = {
			name: "broken",
			extract: async ({ result }) =>
				result.finalUrl.endsWith("/hub") ? ({} as PluginPage) : undefined,
		};
		const { pages, summary } = await crawled(`${origin}/docs/`, {
			plugins: [broken],
		});
		expect(
			pages.find((page) => page.url === `${origin}/docs/hub`),
		).toMatchObject({ ok: false, failureKind: "extract" });
		expect(paths(pages)).toEqual(["/docs/", "/docs/a", "/docs/hub"]);
		expect(summary).toMatchObject({ pages: 2, failed: 1 });
	});

	test("robots.txt gates the pages a crawl discovers, never the seed", async () => {
		let childHits = 0;
		const { origin } = serve((path) => {
			if (path === "/robots.txt")
				return new Response("User-agent: *\nDisallow: /docs/\n");
			if (path === "/docs/private") childHits++;
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/private"));
			if (path === "/docs/private") return docPage("Private");
			return undefined;
		});
		const { pages, summary } = await crawled(`${origin}/docs/`);
		expect(paths(pages)).toEqual(["/docs/"]);
		expect(childHits).toBe(0);
		expect(summary).toMatchObject({ pages: 1, failed: 0 });
	});

	test("reads the seed while robots.txt is pending, but gates discovered pages on it", async () => {
		const seedRequested = Promise.withResolvers<void>();
		let rulesReady = false;
		let childHits = 0;
		const { origin } = serve(async (path) => {
			if (path === "/robots.txt") {
				await seedRequested.promise;
				rulesReady = true;
				return new Response("User-agent: *\nDisallow: /docs/child");
			}
			if (path === "/docs/") {
				seedRequested.resolve();
				return docPage("Docs", linksTo("/docs/child"));
			}
			if (path === "/docs/child") childHits++;
			return undefined;
		});
		onTestFinished(() => seedRequested.resolve());
		const { pages, summary } = await crawled(`${origin}/docs/`, {
			max: 2,
			timeoutMs: 500,
		});
		expect(rulesReady).toBe(true);
		expect(summary.robots).toBeUndefined();
		expect(paths(pages)).toEqual(["/docs/"]);
		expect(childHits).toBe(0);
	});

	test("map lists what a crawl starts from, within the same limit", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/llms.txt")
				return markdownResponse(
					`# Docs\n\n${Array.from({ length: 12 }, (_, i) => `- [Page ${i}](/docs/p${i}.md)`).join("\n")}`,
				);
			if (path === "/docs/") return docPage("Docs");
			if (/^\/docs\/p\d+\.md$/.test(path))
				return markdownResponse(`# ${path}\n\nListed page ${path}.`);
			return undefined;
		});
		const mapped = await map(`${origin}/docs/`);
		expect(mapped).toMatchObject({
			seed: `${origin}/docs/`,
			scope: "/docs/",
			truncated: false,
		});
		expect(mapped.urls).toHaveLength(13);
		expect(mapped.urls.filter((item) => item.source === "llms")).toHaveLength(
			12,
		);
		const { pages } = await crawled(`${origin}/docs/`);
		expect(pages.map((page) => page.url).sort()).toEqual(
			mapped.urls.map((item) => item.url).sort(),
		);
		const limited = await map(`${origin}/docs/`, { max: 5 });
		expect(limited.urls).toHaveLength(5);
		expect(limited.truncated).toBe(true);
		// A limit the list just fits is not a cut; one page short is.
		expect(await map(`${origin}/docs/`, { max: 13 })).toMatchObject({
			truncated: false,
		});
		expect(await map(`${origin}/docs/`, { max: 12 })).toMatchObject({
			truncated: true,
		});
		const few = await crawled(`${origin}/docs/`, { max: 5 });
		expect(few.pages).toHaveLength(5);
	});

	test("an abandoned or cancelled crawl settles its summary", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return docPage("Docs", linksTo("/docs/a", "/docs/b"));
			if (path === "/docs/a" || path === "/docs/b") return docPage(path);
			return undefined;
		});
		// Raced, so a summary that never settles fails instead of hanging.
		const outcome = (summary: Promise<unknown>) =>
			Promise.race([
				summary.then(
					() => "resolved",
					(error) => String(error),
				),
				Bun.sleep(2_000).then(() => "pending"),
			]);
		const abandoned = crawl(`${origin}/docs/`, { render: "never" });
		for await (const _ of abandoned) break;
		expect(await outcome(abandoned.summary)).toContain(
			"stopped before the crawl finished",
		);
		const controller = new AbortController();
		const cancelled = crawl(`${origin}/docs/`, {
			render: "never",
			signal: controller.signal,
		});
		await expect(
			(async () => {
				for await (const _ of cancelled)
					controller.abort(new Error("cancelled"));
			})(),
		).rejects.toThrow("cancelled");
		expect(await outcome(cancelled.summary)).toBe("Error: cancelled");
	});

	test("a crawl reads its pages once", async () => {
		const { origin, requests } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/a"));
			if (path === "/docs/a") return docPage("A");
			return undefined;
		});
		const run = crawl(`${origin}/docs/`, { render: "never" });
		expect(await collect(run)).toHaveLength(2);
		const read = requests.length;
		// Reading again, with a cache or without, is refused rather than run
		// on what the first reading left.
		let opened = false;
		expect(() =>
			run.pages({
				cache: async () => {
					opened = true;
					throw new Error("a second reading opened its cache");
				},
			}),
		).toThrow("A crawl reads its pages once");
		await expect(collect(run)).rejects.toThrow("A crawl reads its pages once");
		expect(opened).toBe(false);
		expect(requests).toHaveLength(read);
		expect(await run.summary).toMatchObject({ pages: 2, complete: true });
	});
});

describe("crawling into a folder", () => {
	test("an incomplete crawl never deletes pages", async () => {
		let unavailable = false;
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/hub"));
			if (path === "/docs/hub")
				return unavailable
					? new Response("unavailable", {
							status: 503,
							headers: { "retry-after": "0" },
						})
					: docPage("Hub", linksTo("/docs/a", "/docs/b"));
			if (path === "/docs/a" || path === "/docs/b") return docPage(path);
			return undefined;
		});
		const dir = join(await tempDir("crawl-incomplete"), "folder");
		const first = await crawlInto(dir, `${origin}/docs/`);
		expect(first.folder).toMatchObject({ pages: 4, complete: true });
		const index = await readFile(join(dir, "docsnap.json"), "utf8");
		unavailable = true;
		const second = await crawlInto(dir, `${origin}/docs/`);
		expect(await second.run.summary).toMatchObject({ complete: false });
		expect(second.folder).toMatchObject({
			pages: 1,
			removed: [],
			kept: ["a", "b", "hub"],
			complete: false,
		});
		expect(await readFile(join(dir, "docsnap.json"), "utf8")).toBe(index);
		expect(await readFile(join(dir, "a.md"), "utf8")).toContain("/docs/a");
	});

	test("a complete crawl removes pages that are no longer linked", async () => {
		let removed = false;
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/") return docPage("Docs", linksTo("/docs/hub"));
			if (path === "/docs/hub")
				return docPage(
					"Hub",
					removed
						? linksTo("/docs/a", "/docs/c")
						: linksTo("/docs/a", "/docs/b"),
				);
			if (path === "/docs/a") return docPage("Alpha");
			if (path === "/docs/b" && !removed) return docPage("Beta");
			if (path === "/docs/c" && removed) return docPage("Gamma");
			return undefined;
		});
		const dir = join(await tempDir("crawl-remove"), "folder");
		await crawlInto(dir, `${origin}/docs/`);
		removed = true;
		const { folder } = await crawlInto(dir, `${origin}/docs/`);
		expect(folder).toMatchObject({
			pages: 4,
			added: ["c"],
			changed: ["hub"],
			removed: ["b"],
			complete: true,
		});
		const index = JSON.parse(await readFile(join(dir, "docsnap.json"), "utf8"));
		expect(index.pages.map((entry: { path: string }) => entry.path)).toEqual([
			"a",
			"c",
			"hub",
			"index",
		]);
	});

	test("a crawl whose seed fails keeps the folder as it was", async () => {
		let down = false;
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return down
					? new Response("gone", { status: 404 })
					: docPage("Docs", linksTo("/docs/a"));
			if (path === "/docs/a") return down ? undefined : docPage("A");
			return undefined;
		});
		const dir = join(await tempDir("crawl-seed-fails"), "folder");
		await crawlInto(dir, `${origin}/docs/`);
		down = true;
		const { folder } = await crawlInto(dir, `${origin}/docs/`);
		expect(folder).toMatchObject({
			pages: 0,
			removed: [],
			kept: ["a", "index"],
		});
	});

	test("a cancelled crawl commits the pages it read and removes none", async () => {
		const controller = new AbortController();
		let revised = false;
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/")
				return docPage("Docs", linksTo("/docs/a", "/docs/b"));
			if (path === "/docs/a") return docPage(revised ? "A, revised" : "A");
			if (path === "/docs/b") {
				// Cancelled while b is read: a is read, and b never is.
				if (revised) controller.abort(new Error("cancelled"));
				return docPage(revised ? "B, revised" : "B");
			}
			return undefined;
		});
		const dir = join(await tempDir("crawl-cancelled"), "folder");
		await crawlInto(dir, `${origin}/docs/`);
		revised = true;
		const run = crawl(`${origin}/docs/`, {
			render: "never",
			concurrency: 1,
			signal: controller.signal,
		});
		await expect(writeCrawl(dir, run)).rejects.toThrow("cancelled");
		await expect(run.summary).rejects.toThrow("cancelled");
		expect(await readFile(join(dir, "a.md"), "utf8")).toContain("A, revised");
		// The page the crawl never reached stays as the last run wrote it.
		expect(await readFile(join(dir, "b.md"), "utf8")).not.toContain("revised");
		const index = JSON.parse(await readFile(join(dir, "docsnap.json"), "utf8"));
		expect(index.pages.map((entry: { path: string }) => entry.path)).toEqual([
			"a",
			"b",
			"index",
		]);
	});

	test("a crawl already read writes nothing, and leaves the folder free", async () => {
		const { origin } = serve((path) => {
			if (path === "/robots.txt") return robotsOpen();
			if (path === "/docs/") return docPage("Docs");
			return undefined;
		});
		const dir = join(await tempDir("crawl-read-twice"), "folder");
		const run = crawl(`${origin}/docs/`, { render: "never" });
		await collect(run);
		await expect(writeCrawl(dir, run)).rejects.toThrow(
			"A crawl reads its pages once",
		);
		expect(await stat(dir).catch(() => undefined)).toBeUndefined();
		const { folder } = await crawlInto(dir, `${origin}/docs/`);
		expect(folder).toMatchObject({ pages: 1, added: ["index"] });
	});
});
