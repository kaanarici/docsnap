import { describe, expect, onTestFinished, test } from "bun:test";
import { parseHTML } from "linkedom";
import { defaultCrawlMax } from "../src/core/limits.ts";
import { crawl } from "../src/crawl/crawl.ts";
import { startDiscovery } from "../src/discover/index.ts";
import { discoverLlms } from "../src/discover/llms.ts";
import {
	discoverFetchedResources,
	discoverPageResources,
} from "../src/extract/links.ts";
import { resolveCrawlSettings } from "../src/settings.ts";
import {
	allowTestOrigin,
	collect,
	okFetch,
	testCrawlSettings,
} from "./fixtures.ts";

function listed(session: Awaited<ReturnType<typeof startDiscovery>>) {
	return drain(session).then((found) =>
		found.map((item) => ({
			path: new URL(item.url).pathname,
			source: item.source,
			wasSeed: item.wasSeed === true,
		})),
	);
}

// Everything discovery lists, including sitemaps that arrive after a crawl
// would already have started.
async function drain(session: Awaited<ReturnType<typeof startDiscovery>>) {
	await session.pending;
	const urls = [];
	for (;;) {
		const batch = await session.frontier.take(10);
		if (batch.length === 0) return urls;
		urls.push(...batch);
	}
}

function serve(routes: Record<string, { body: string; type?: string }>) {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			const route = routes[path];
			if (!route) return new Response("not found", { status: 404 });
			return new Response(route.body, {
				headers: { "content-type": route.type ?? "text/html" },
			});
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	return origin;
}

function siteConfig(origin: string, max = 8) {
	return testCrawlSettings(`${origin}/`, {
		max,
		concurrency: 2,
		perOrigin: 2,
	});
}

describe("discovery takes the union of every source", () => {
	test("lists a whole llms corpus under the default page limit", async () => {
		const links = Array.from(
			{ length: 71 },
			(_, index) => `- [Page ${index}](/docs/${index})`,
		).join("\n");
		const origin = serve({
			"/": { body: "<main>Home</main>" },
			"/llms.txt": { type: "text/markdown", body: `# Docs\n\n${links}` },
		});
		const config = resolveCrawlSettings(origin, { concurrency: 2 });
		expect(config.max).toBe(defaultCrawlMax);
		const found = await drain(await startDiscovery(config));
		expect(found).toHaveLength(72);
		expect(found.filter((item) => item.source === "llms")).toHaveLength(71);
	});

	test("crawls every page an llms corpus lists", async () => {
		const links = Array.from(
			{ length: 55 },
			(_, index) => `- [Page ${index}](/docs/${index})`,
		).join("\n");
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/")
					return new Response(
						`<main><h1>Home</h1><p>${"Public documentation. ".repeat(20)}</p></main>`,
						{
							headers: { "content-type": "text/html" },
						},
					);
				if (path === "/llms.txt")
					return new Response(`# Docs\n\n${links}`, {
						headers: { "content-type": "text/markdown" },
					});
				if (/^\/docs\/\d+$/.test(path))
					return new Response(
						`<main><h1>${path}</h1><p>${"Useful documentation. ".repeat(20)}</p></main>`,
						{ headers: { "content-type": "text/html" } },
					);
				return new Response("missing", { status: 404 });
			},
		});
		onTestFinished(() => server.stop(true));
		const origin = server.url.origin;
		allowTestOrigin(origin);
		const run = crawl(origin, { render: "never" });
		const pages = await collect(run);
		expect(pages.filter((page) => page.ok)).toHaveLength(56);
		expect(await run.summary).toMatchObject({
			pages: 56,
			failed: 0,
			maxReached: false,
			complete: true,
		});
	});

	test("merges llms.txt and sitemap entries, listing each page once", async () => {
		const origin = serve({
			"/": { body: "<main>Home</main>" },
			"/llms.txt": {
				type: "text/markdown",
				body: "# Docs\n\n- [One](/docs/one)\n",
			},
			"/sitemap.xml": {
				type: "application/xml",
				body: `<urlset>
					<url><loc>/docs/one</loc></url>
					<url><loc>/docs/two</loc></url>
					<url><loc>/docs/three</loc></url>
				</urlset>`,
			},
			"/docs/one": { body: "<main>One</main>" },
			"/docs/two": { body: "<main>Two</main>" },
			"/docs/three": { body: "<main>Three</main>" },
		});
		const config = siteConfig(origin);
		config.include = ["/docs/**"];

		// One filtered llms.txt entry does not hide the sitemap's other pages.
		expect(await listed(await startDiscovery(config))).toEqual([
			{ path: "/", source: "seed", wasSeed: true },
			{ path: "/docs/one", source: "llms", wasSeed: false },
			{ path: "/docs/two", source: "sitemap", wasSeed: false },
			{ path: "/docs/three", source: "sitemap", wasSeed: false },
		]);
	});

	test("applies path filters before accepting llms.txt candidates", async () => {
		const origin = serve({
			"/": { body: "<main>Home</main>" },
			"/llms.txt": {
				type: "text/markdown",
				body: [
					"# Docs",
					"- [One](/docs/one)",
					"- [Two](/docs/two)",
					"- [Three](/docs/three)",
					"- [Internal](/docs/internal/secret)",
					"- [Blog](/blog/post)",
				].join("\n"),
			},
		});
		const config = siteConfig(origin);
		config.include = ["/docs/**"];
		config.exclude = ["/docs/internal/**"];

		expect(await listed(await startDiscovery(config))).toEqual([
			{ path: "/", source: "seed", wasSeed: true },
			{ path: "/docs/one", source: "llms", wasSeed: false },
			{ path: "/docs/two", source: "llms", wasSeed: false },
			{ path: "/docs/three", source: "llms", wasSeed: false },
		]);
	});

	test("expands a filtered-out section index to reach matching pages", async () => {
		const origin = serve({
			"/": { body: "<main>Home</main>" },
			"/llms.txt": {
				type: "text/markdown",
				body: "# Docs\n\n- [Index](/index.md)",
			},
			"/index.md": {
				type: "text/markdown",
				body: "- [A](/docs/api/a)\n- [B](/docs/api/b)\n- [C](/docs/api/c)",
			},
		});
		const config = siteConfig(origin);
		config.include = ["/docs/api/**"];

		expect(await listed(await startDiscovery(config))).toEqual([
			{ path: "/", source: "seed", wasSeed: true },
			{ path: "/docs/api/a", source: "llms", wasSeed: false },
			{ path: "/docs/api/b", source: "llms", wasSeed: false },
			{ path: "/docs/api/c", source: "llms", wasSeed: false },
		]);
	});

	test("falls back to llms.txt when the seed page itself fails", async () => {
		const origin = serve({
			"/llms.txt": {
				type: "text/markdown",
				body: "# Docs\n\n- [One](/one)\n- [Two](/two)\n- [Three](/three)",
			},
			"/one": { body: "<main>One</main>" },
			"/two": { body: "<main>Two</main>" },
			"/three": { body: "<main>Three</main>" },
		});

		expect(await listed(await startDiscovery(siteConfig(origin)))).toEqual([
			{ path: "/", source: "seed", wasSeed: true },
			{ path: "/one", source: "llms", wasSeed: false },
			{ path: "/two", source: "llms", wasSeed: false },
			{ path: "/three", source: "llms", wasSeed: false },
		]);
	});

	test("adds the seed page's links to an llms.txt corpus", async () => {
		const origin = serve({
			"/": {
				body: '<main>Home</main><a href="/crawled">Crawled</a>',
			},
			"/llms.txt": {
				type: "text/markdown",
				body: "# Docs\n\n- [One](/one)\n- [Two](/two)\n- [Three](/three)\n",
			},
			"/one": { body: "<main>One</main>" },
			"/two": { body: "<main>Two</main>" },
			"/three": { body: "<main>Three</main>" },
			"/crawled": { body: "<main>Crawled</main>" },
		});

		expect(await listed(await startDiscovery(siteConfig(origin)))).toEqual([
			{ path: "/", source: "seed", wasSeed: true },
			{ path: "/one", source: "llms", wasSeed: false },
			{ path: "/two", source: "llms", wasSeed: false },
			{ path: "/three", source: "llms", wasSeed: false },
			{ path: "/crawled", source: "crawl", wasSeed: false },
		]);
	});

	test("adds the seed page's links to a sitemap corpus", async () => {
		const origin = serve({
			"/": {
				body: '<main>Home</main><a href="/crawled">Crawled</a>',
			},
			"/sitemap.xml": {
				type: "application/xml",
				body: `<?xml version="1.0"?><urlset>
					<url><loc>/s1</loc></url>
					<url><loc>/s2</loc></url>
					<url><loc>/s3</loc></url>
				</urlset>`,
			},
			"/s1": { body: "<main>S1</main>" },
			"/s2": { body: "<main>S2</main>" },
			"/s3": { body: "<main>S3</main>" },
			"/crawled": { body: "<main>Crawled</main>" },
		});

		expect(await listed(await startDiscovery(siteConfig(origin)))).toEqual([
			{ path: "/", source: "seed", wasSeed: true },
			{ path: "/s1", source: "sitemap", wasSeed: false },
			{ path: "/s2", source: "sitemap", wasSeed: false },
			{ path: "/s3", source: "sitemap", wasSeed: false },
			{ path: "/crawled", source: "crawl", wasSeed: false },
		]);
	});

	test("takes an explicit llms.txt seed as the one closed list", async () => {
		const origin = serve({
			"/": { body: '<main>Home</main><a href="/crawled">Crawled</a>' },
			"/llms.txt": {
				type: "text/markdown",
				body: "# Docs\n\n- [One](/one)\n- [Two](/two)\n",
			},
			"/sitemap.xml": {
				type: "application/xml",
				body: "<urlset><url><loc>/three</loc></url></urlset>",
			},
			"/one": { body: '<main>One</main><a href="/four">Four</a>' },
			"/two": { body: "<main>Two</main>" },
		});
		const session = await startDiscovery(
			testCrawlSettings(`${origin}/llms.txt`, { max: 8 }),
		);
		expect(session.frontier.expand).toBe(false);
		expect(await listed(session)).toEqual([
			{ path: "/one", source: "llms", wasSeed: false },
			{ path: "/two", source: "llms", wasSeed: false },
		]);
		// Pages read from a closed list add no links to it.
		session.frontier.observeLinks(`${origin}/one`, [`${origin}/four`]);
		expect(session.frontier.take(10)).toEqual([]);
	});

	test("crawls the seed page's links when there is no index", async () => {
		const origin = serve({
			"/": {
				body: '<main>Home</main><a href="/one">One</a><a href="/two">Two</a>',
			},
			"/one": { body: "<main>One</main>" },
			"/two": { body: "<main>Two</main>" },
		});

		expect(await listed(await startDiscovery(siteConfig(origin)))).toEqual([
			{ path: "/", source: "seed", wasSeed: true },
			{ path: "/one", source: "crawl", wasSeed: false },
			{ path: "/two", source: "crawl", wasSeed: false },
		]);
	});
});

test("discovers links at the end of a large page from the document it was parsed into", () => {
	const tail = '<a href="/after-limit">After limit</a>';
	const html = `<main>${"x".repeat(1_000_100)}${tail}</main>`;
	const document = parseHTML(html).document;
	const resources = discoverPageResources(
		html,
		"https://example.com/",
		false,
		document,
	);

	expect(resources.links).toContain("https://example.com/after-limit");
	expect(resources.truncated).toBeUndefined();
});

test("discovers links anywhere in a megabyte-long HTML page", async () => {
	const before = '<a href="/before-limit">Before</a>';
	const tail = '<a href="/after-limit">After</a>';
	const html = `<main>${before}${"x".repeat(1_000_100)}${tail}</main>`;
	const resources = discoverFetchedResources(
		okFetch("https://example.com/", html),
	);

	expect(resources.links).toContain("https://example.com/before-limit");
	expect(resources.links).toContain("https://example.com/after-limit");
	expect(resources.truncated).toBeUndefined();
});

test("rejects a large unfinished Markdown link corpus", async () => {
	const seed = "https://example.com/";
	const llms = `${seed}llms.txt`;
	const cache = new Map([
		[
			llms,
			Promise.resolve(
				okFetch(llms, `[Docs](${"x".repeat(1_000_000)}`, {
					contentType: "text/markdown",
				}),
			),
		],
	]);
	await expect(
		discoverLlms(seed, testCrawlSettings(seed, { max: 10 }), { cache }),
	).resolves.toEqual([]);
});

test("uses section indexes instead of an available full corpus", async () => {
	const seed = "https://example.com/";
	const cache = new Map([
		[
			`${seed}llms.txt`,
			Promise.resolve(
				okFetch(
					`${seed}llms.txt`,
					"Full text: https://example.com/llms-full.txt\n\n- [Guide](https://example.com/guide/llms.txt)",
					{ contentType: "text/markdown" },
				),
			),
		],
		[
			"https://example.com/guide/llms.txt",
			Promise.resolve(
				okFetch(
					"https://example.com/guide/llms.txt",
					"- [One](/guide/one)\n- [Two](/guide/two)\n- [Three](/guide/three)",
					{ contentType: "text/markdown" },
				),
			),
		],
		[
			"https://example.com/llms-full.txt",
			Promise.resolve(
				okFetch(
					"https://example.com/llms-full.txt",
					"- [Bogus](/data)\n- [Old](/removed.mdx)",
					{ contentType: "text/markdown" },
				),
			),
		],
	]);
	const urls = await discoverLlms(seed, testCrawlSettings(seed, { max: 20 }), {
		cache,
	});
	expect(urls).toEqual([
		"https://example.com/guide/one",
		"https://example.com/guide/two",
		"https://example.com/guide/three",
	]);
});

test("keeps a full corpus when the smaller index only links home", async () => {
	const seed = "https://example.com/";
	const cache = new Map([
		[
			`${seed}llms.txt`,
			Promise.resolve(
				okFetch(
					`${seed}llms.txt`,
					"- [Home](/)\n- [Full](https://example.com/llms-full.txt)",
					{ contentType: "text/markdown" },
				),
			),
		],
		[
			"https://example.com/llms-full.txt",
			Promise.resolve(
				okFetch(
					"https://example.com/llms-full.txt",
					"- [One](/one)\n- [Two](/two)\n- [Three](/three)",
					{ contentType: "text/markdown" },
				),
			),
		],
	]);
	const urls = await discoverLlms(seed, testCrawlSettings(seed, { max: 20 }), {
		cache,
	});
	expect(urls).toEqual([
		"https://example.com/one",
		"https://example.com/two",
		"https://example.com/three",
	]);
});
