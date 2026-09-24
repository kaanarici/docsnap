import { describe, expect, test } from "bun:test";
import { crawl } from "../src/crawl/crawl.ts";
import { startDiscovery } from "../src/discover/index.ts";
import {
	loadRobots,
	maxRobotsBytes,
	robotsFromFetch,
} from "../src/fetch/robots.ts";
import { read } from "../src/read/read.ts";
import {
	allowTestOrigin,
	collect,
	htmlResponse,
	serve,
	testCrawlSettings,
	testSettings,
} from "./fixtures.ts";

const origin = "https://docs.example.com";

describe("robots fetch policy", () => {
	test.each([
		{
			budget: "dedicated",
			maxBytes: maxRobotsBytes * 2,
			bodyBytes: maxRobotsBytes + 1,
		},
		{ budget: "configured", maxBytes: 1_024, bodyBytes: 1_025 },
	])(
		"fails closed above the $budget byte budget",
		async ({ maxBytes, bodyBytes }) => {
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () => new Response("x".repeat(bodyBytes)),
			});
			const localOrigin = `http://127.0.0.1:${server.port}`;
			allowTestOrigin(localOrigin);
			try {
				const robots = await loadRobots(
					localOrigin,
					testSettings({ maxBytes }),
				);
				expect(robots.allowed(`${localOrigin}/page`)).toBe(false);
			} finally {
				server.stop(true);
			}
		},
	);

	test("treats 4xx as open", () => {
		const robots = robotsFromFetch(
			{ ok: false, status: 404, body: "" },
			origin,
		);
		expect(robots.allowed(`${origin}/private`)).toBe(true);
	});

	test("treats 5xx and network failures as closed and records why", () => {
		for (const status of [503, 0]) {
			const robots = robotsFromFetch(
				{ ok: false, status, body: "", error: "request timed out" },
				origin,
			);
			expect(robots.allowed(`${origin}/guide`)).toBe(false);
			expect(robots.unavailable).toBe("request timed out");
		}
	});

	test("reports an unreachable robots.txt instead of silently crawling only the seed", async () => {
		const hung = Promise.withResolvers<void>();
		const { origin: localOrigin } = serve(async (path) => {
			if (path === "/robots.txt") {
				await hung.promise;
				return new Response("User-agent: *\nAllow: /");
			}
			return htmlResponse(
				`<main><h1>Docs</h1><p>${"Useful documentation content. ".repeat(20)}</p><a href="/docs/child">Child</a></main>`,
			);
		});
		try {
			const run = crawl(`${localOrigin}/docs/`, {
				max: 3,
				timeoutMs: 100,
				render: "never",
			});
			const pages = await collect(run);
			expect(pages.map((page) => page.url)).toEqual([`${localOrigin}/docs/`]);
			const summary = await run.summary;
			expect(summary).toMatchObject({ pages: 1, failed: 0 });
			expect(summary.robots).toMatchObject({ origin: localOrigin });
			expect(summary.robots?.unavailable).toContain("timed out");
			// The child was never tried, so the crawl cannot show it is gone.
			expect(summary.complete).toBe(false);
		} finally {
			hung.resolve();
		}
	});

	test("captures an explicit seed without crawling its robots-blocked links", async () => {
		let childHits = 0;
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				requests.push(path);
				if (path === "/robots.txt") {
					return new Response("User-agent: *\nDisallow: /\n");
				}
				if (path === "/child") childHits++;
				return new Response(
					`<main><h1>Explicit seed</h1><p>${"Explicit seed documentation. ".repeat(8)}</p><a href="/child">Child</a></main>`,
					{
						headers: { "content-type": "text/html" },
					},
				);
			},
		});
		const localOrigin = `http://127.0.0.1:${server.port}`;
		allowTestOrigin(localOrigin);
		try {
			const session = await startDiscovery(
				testCrawlSettings(`${localOrigin}/guide`, { max: 2 }),
			);
			const seed = await session.frontier.take(2);
			expect(seed).toHaveLength(1);
			expect(seed[0]).toMatchObject({
				url: `${localOrigin}/guide`,
				wasSeed: true,
				fetched: { ok: true },
			});
			expect(await session.frontier.take(2)).toEqual([]);

			// A read never consults robots.txt for the page it was given.
			requests.length = 0;
			expect(await read(`${localOrigin}/guide`)).toMatchObject({ ok: true });
			expect(requests).toEqual(["/guide"]);
			expect(childHits).toBe(0);
		} finally {
			server.stop(true);
		}
	});

	test.each([
		{
			path: "/llms.txt",
			contentType: "text/markdown",
			body: "# Docs\n\n- [Allowed](/allowed)\n- [Blocked](/blocked)",
			source: "llms",
		},
	] as const)(
		"parses an explicit $source resource while filtering listed pages through robots",
		async ({ path, contentType, body, source }) => {
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const requested = new URL(request.url).pathname;
					if (requested === "/robots.txt") {
						return new Response(
							`User-agent: *\nDisallow: ${path}\nDisallow: /blocked\n`,
						);
					}
					if (requested === path) {
						return new Response(body, {
							headers: { "content-type": contentType },
						});
					}
					return new Response("page");
				},
			});
			const localOrigin = `http://127.0.0.1:${server.port}`;
			allowTestOrigin(localOrigin);
			try {
				const session = await startDiscovery(
					testCrawlSettings(`${localOrigin}${path}`, { max: 2 }),
				);
				expect(await session.frontier.take(2)).toEqual([
					expect.objectContaining({
						url: `${localOrigin}/allowed`,
						source,
					}),
				]);
			} finally {
				server.stop(true);
			}
		},
	);
});
