import { expect, onTestFinished, test } from "bun:test";
import type { ReadResult } from "../src/core/types.ts";
import { crawl } from "../src/crawl/crawl.ts";
import {
	fetchCandidate,
	markdownAlternateUrl,
} from "../src/fetch/candidate.ts";
import { read } from "../src/read/read.ts";
import type { CrawlOptions } from "../src/settings.ts";
import { allowTestOrigin, collect, testSettings } from "./fixtures.ts";

const htmlPage = (title: string, links = "") =>
	new Response(
		`<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${`${title} rendered as HTML. `.repeat(12)}</p>${links}</main></body></html>`,
		{ headers: { "content-type": "text/html" } },
	);
const markdownPage = (title: string, links = "") =>
	new Response(
		`# ${title}\n\n${`${title} served as Markdown. `.repeat(12)}\n\n${links}`,
		{ headers: { "content-type": "text/markdown" } },
	);

function serve(
	routes: (path: string) => Response | undefined,
	robots = "User-agent: *\nAllow: /\n",
) {
	const requests: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			if (path === "/robots.txt") return new Response(robots);
			return routes(path) ?? new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	return { origin, requests };
}

async function crawled(url: string, options: CrawlOptions) {
	const run = crawl(url, { render: "never", ...options });
	const pages = await collect(run);
	return { pages: byUrl(pages), summary: await run.summary };
}

// Crawls yield pages as they finish; compare them in URL order.
function byUrl(pages: ReadResult[]) {
	return [...pages].sort((a, b) =>
		a.url < b.url ? -1 : a.url > b.url ? 1 : 0,
	);
}

const appShell = () =>
	new Response('<html><body><div id="root"></div></body></html>', {
		headers: { "content-type": "text/html" },
	});

test("maps page URLs to Markdown alternates", () => {
	const base = "https://docs.example.com";
	expect(markdownAlternateUrl(`${base}/guide`)).toBe(`${base}/guide.md`);
	expect(markdownAlternateUrl(`${base}/guide/`)).toBe(`${base}/guide/index.md`);
	expect(markdownAlternateUrl(`${base}/guide.html`)).toBe(`${base}/guide.md`);
	expect(markdownAlternateUrl(`${base}/guide.md`)).toBeUndefined();
	expect(markdownAlternateUrl(`${base}/guide?v=2`)).toBeUndefined();
	expect(markdownAlternateUrl(`${base}/report.pdf`)).toBeUndefined();
});

test("captures a site through Markdown alternates without fetching the HTML pages", async () => {
	const { origin, requests } = serve((path) => {
		if (path === "/docs/")
			return htmlPage("Docs", '<a href="/docs/a">A</a><a href="/docs/b">B</a>');
		if (path === "/docs/index.md")
			return markdownPage("Docs", "[A](/docs/a)\n[B](/docs/b)");
		if (path === "/docs/a.md") return markdownPage("Alpha");
		if (path === "/docs/b.md") return markdownPage("Beta");
		if (path === "/docs/a" || path === "/docs/b") return htmlPage(path);
		return undefined;
	});
	const { pages, summary } = await crawled(`${origin}/docs/`, {
		preferMarkdown: true,
	});
	expect(summary).toMatchObject({ complete: true, pages: 3, failed: 0 });
	expect(
		pages.map((page) => [
			page.url,
			page.ok ? page.sourceUrl : page.error,
			page.ok && page.extractor,
		]),
	).toEqual([
		[`${origin}/docs/`, `${origin}/docs/index.md`, "markdown"],
		[`${origin}/docs/a`, `${origin}/docs/a.md`, "markdown"],
		[`${origin}/docs/b`, `${origin}/docs/b.md`, "markdown"],
	]);
	expect(requests.filter((path) => /^\/docs\/[ab]$/.test(path))).toEqual([]);
	const alpha = pages[1];
	expect(alpha?.ok && alpha.markdown).toContain("Alpha served as Markdown");
});

test("stops probing alternates after the first miss on an origin", async () => {
	const { origin, requests } = serve((path) => {
		if (path.endsWith(".md")) return undefined;
		if (path === "/docs/")
			return htmlPage(
				"Docs",
				'<a href="/docs/a">A</a><a href="/docs/b">B</a><a href="/docs/c">C</a>',
			);
		if (/^\/docs\/[abc]$/.test(path)) return htmlPage(path);
		return undefined;
	});
	const { pages, summary } = await crawled(`${origin}/docs/`, {
		preferMarkdown: true,
	});
	expect(summary).toMatchObject({ complete: true, pages: 4 });
	expect(requests.filter((path) => path.endsWith(".md"))).toEqual([
		"/docs/index.md",
	]);
	expect(pages.every((page) => page.ok && !page.sourceUrl)).toBe(true);
});

test("keeps alternate support deterministic when concurrent probes finish out of order", async () => {
	const requests: string[] = [];
	// b's alternate answers only after a's has failed.
	const aFailed = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			if (path === "/docs/index.md") return markdownPage("Docs");
			if (path === "/docs/a.md") {
				aFailed.resolve();
				return new Response("missing", { status: 404 });
			}
			if (path === "/docs/b.md") {
				await aFailed.promise;
				return markdownPage("Beta");
			}
			if (path === "/docs/c.md") return markdownPage("Gamma");
			return htmlPage(path);
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	const config = testSettings({
		preferMarkdown: true,
		concurrency: 2,
		perOrigin: 2,
	});
	await fetchCandidate({ url: `${origin}/docs/` }, config);
	await Promise.all(
		["a", "b"].map((page) =>
			fetchCandidate({ url: `${origin}/docs/${page}` }, config),
		),
	);
	await fetchCandidate({ url: `${origin}/docs/c` }, config);
	expect(requests).not.toContain("/docs/c.md");
});

test("keeps the explicit crawl seed but lets robots.txt veto its alternate", async () => {
	const { origin, requests } = serve((path) => {
		if (path === "/guide") return htmlPage("Guide");
		if (path === "/guide.md") return markdownPage("Guide");
		return undefined;
	}, "User-agent: *\nDisallow: /guide.md\n");
	const { pages, summary } = await crawled(`${origin}/guide`, {
		preferMarkdown: true,
		max: 1,
	});
	expect(summary).toMatchObject({ pages: 1 });
	expect(requests).not.toContain("/guide.md");
	const [page] = pages;
	expect(page?.ok && page.markdown).toContain("Guide rendered as HTML");
});

test("a read fetches the requested page without speculative requests", async () => {
	const { origin, requests } = serve((path) =>
		path === "/guide" ? htmlPage("Direct") : undefined,
	);
	const page = await read(`${origin}/guide`);
	expect(page.ok && page.markdown).toContain("Direct rendered as HTML");
	expect(requests).toEqual(["/guide"]);
});

test("an unreadable crawl page recovers Markdown without refetching the original", async () => {
	const { origin, requests } = serve((path) => {
		if (path === "/guide") return appShell();
		if (path === "/guide.md") return markdownPage("Recovered");
		return undefined;
	});
	const { pages } = await crawled(`${origin}/guide`, { max: 1 });
	expect(pages).toEqual([
		expect.objectContaining({ ok: true, sourceUrl: `${origin}/guide.md` }),
	]);
	expect(requests.filter((path) => path === "/guide")).toHaveLength(1);
	expect(requests.filter((path) => path === "/guide.md")).toHaveLength(1);
	// The guessed URL waits for robots.txt; the explicit page does not.
	expect(requests.indexOf("/robots.txt")).toBeLessThan(
		requests.indexOf("/guide.md"),
	);
});

test("an unreadable crawl seed keeps robots protection for its guessed alternate", async () => {
	const { origin, requests } = serve(
		(path) => (path === "/guide" ? appShell() : undefined),
		"User-agent: *\nDisallow: /guide.md\n",
	);
	const { pages, summary } = await crawled(`${origin}/guide`, { max: 1 });
	expect(pages).toEqual([
		expect.objectContaining({ ok: false, failureKind: "app_shell" }),
	]);
	expect(summary.pages).toBe(0);
	expect(requests).toContain("/robots.txt");
	expect(requests).not.toContain("/guide.md");
});

test("a failed Markdown recovery does not download the original twice", async () => {
	const { origin, requests } = serve((path) =>
		path === "/guide" ? appShell() : undefined,
	);
	const recovered = await read(`${origin}/guide`, { render: "never" });
	expect(recovered).toMatchObject({ ok: false, failureKind: "app_shell" });
	expect(requests).toEqual(["/guide", "/guide.md"]);
	requests.length = 0;
	const { pages } = await crawled(`${origin}/guide`, { max: 1 });
	expect(pages).toEqual([
		expect.objectContaining({ ok: false, failureKind: "app_shell" }),
	]);
	expect(requests.filter((path) => path === "/guide")).toHaveLength(1);
	expect(requests.filter((path) => path === "/guide.md")).toHaveLength(1);
});
