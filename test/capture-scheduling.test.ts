import { expect, onTestFinished, test } from "bun:test";
import { createServer } from "node:http";
import { requestPublicHttp } from "../src/fetch/transport.ts";
import { capture, map } from "../src/index.ts";
import { readPriorOutput } from "../src/output/prior.ts";
import type { CorpusSnapshot } from "../src/output/read.ts";
import { allowTestOrigin, tempDir, testConfig } from "./fixtures.ts";

const markdown = (title: string) =>
	`# ${title}\n\n${"Documentation with examples and practical instructions. ".repeat(15)}`;
const html = (title: string, links = "") =>
	new Response(
		`<main data-docsnap-root><h1>${title}</h1><p>${markdown(title)}</p>${links}</main>`,
		{ headers: { "content-type": "text/html" } },
	);

test("map and capture share generated limits and capped traversal order", async () => {
	let fixture = "index";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /\n");
			if (path === "/docs/")
				return html(
					"Docs",
					fixture === "crawl" ? '<a href="/docs/widgets/">Widgets</a>' : "",
				);
			if (path === "/docs/widgets/")
				return html("Widgets", '<a href="/docs/guide.md">Guide</a>');
			if (path === "/llms.txt" && fixture === "index")
				return new Response(
					`# Docs\n\n${Array.from({ length: 55 }, (_, i) => `[Page ${i}](/docs/p${i}.md)`).join("\n")}`,
					{ headers: { "content-type": "text/markdown" } },
				);
			if (path.endsWith(".md") && !path.endsWith("index.md"))
				return new Response(markdown(path), {
					headers: { "content-type": "text/markdown" },
				});
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	allowTestOrigin(server.url.origin);
	for (fixture of ["index", "crawl"]) {
		const options = {
			url: `${server.url.origin}/docs/`,
			...(fixture === "crawl" ? { max: 2 } : {}),
		};
		const mapped = await map(options);
		const captured = await capture({
			...options,
			outDir: await tempDir("shared-traversal"),
		});
		expect(mapped.limit).toBe(captured.summary.max);
		expect(mapped.entries.map((entry) => entry.url)).toEqual(
			captured.pages.filter((record) => record.ok).map((record) => record.url),
		);
		expect(captured.summary.written).toBe(fixture === "crawl" ? 2 : 56);
	}
});

test("refills fetch slots while preserving output order and page limits", async () => {
	let release = () => {};
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	let crossedBatch = false;
	const counts = new Map<string, number>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			counts.set(path, (counts.get(path) ?? 0) + 1);
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /\n");
			if (path === "/docs/") return html("Docs");
			if (path === "/llms.txt")
				return new Response(
					`# Docs\n\n${Array.from({ length: 8 }, (_, i) => `[Page ${i}](/docs/p${i}.md)`).join("\n")}`,
					{ headers: { "content-type": "text/markdown" } },
				);
			if (path === "/docs/p0.md") await blocked;
			if (path === "/docs/p4.md") {
				crossedBatch = true;
				release();
			}
			if (/p\d+\.md$/.test(path))
				return new Response(markdown(path), {
					headers: { "content-type": "text/markdown" },
				});
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => {
		release();
		server.stop(true);
	});
	allowTestOrigin(server.url.origin);
	let timedOut = false;
	const watchdog = setTimeout(() => {
		timedOut = true;
		release();
	}, 800);
	try {
		const captured = await capture({
			url: `${server.url.origin}/docs/`,
			max: 9,
			concurrency: 2,
			outDir: await tempDir("fetch-slots"),
		});
		expect(crossedBatch).toBe(true);
		expect(timedOut).toBe(false);
		expect(captured.summary.written).toBe(9);
		expect(
			captured.pages.slice(1).map((record) => new URL(record.url).pathname),
		).toEqual(Array.from({ length: 8 }, (_, i) => `/docs/p${i}.md`));
		for (let i = 0; i < 8; i++) expect(counts.get(`/docs/p${i}.md`)).toBe(1);
	} finally {
		clearTimeout(watchdog);
	}
});

test("a direct Markdown capture needs no robots request", async () => {
	const paths: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			paths.push(new URL(request.url).pathname);
			return new Response(markdown("Guide"), {
				headers: { "content-type": "text/markdown" },
			});
		},
	});
	onTestFinished(() => server.stop(true));
	allowTestOrigin(server.url.origin);
	const result = await capture({
		url: `${server.url.origin}/guide.md`,
		page: true,
		outDir: await tempDir("direct-seed"),
	});
	expect(result.ok).toBe(true);
	expect(paths).toEqual(["/guide.md"]);
});

test("304 reuses connections and ignores representation content encoding", async () => {
	const sockets = new Set<number>();
	const server = createServer((req, res) => {
		sockets.add(req.socket.remotePort!);
		res.writeHead(304, { etag: '"v1"', "content-encoding": "gzip" });
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("missing address");
	const origin = `http://127.0.0.1:${address.port}`;
	allowTestOrigin(origin);
	const config = testConfig("unused", { seedUrl: `${origin}/guide.md` });
	for (let i = 0; i < 6; i++) {
		const response = await requestPublicHttp(
			config.seedUrl,
			{ "if-none-match": '"v1"' },
			config,
		);
		expect(response.status).toBe(304);
		expect(response.body.byteLength).toBe(0);
	}
	expect(sockets.size).toBe(1);
});

test("prior snapshots invalidate when a file changes", async () => {
	const outDir = await tempDir("prior-snapshot");
	const path = `${outDir}/guide.md`;
	const snapshots = new Map<string, CorpusSnapshot>();
	await Bun.write(path, "old content");
	expect(await readPriorOutput({ outDir }, "guide.md", snapshots)).toBe(
		"old content",
	);
	const old = snapshots.get("guide.md")!;
	await Bun.write(path, "new content");
	expect(await old.isCurrent()).toBe(false);
	expect(await readPriorOutput({ outDir }, "guide.md", snapshots)).toBe(
		"new content",
	);
	expect(snapshots.get("guide.md")).not.toBe(old);
});

test("site seed proceeds while robots is pending, but discovered pages remain gated", async () => {
	const seedRequested = Promise.withResolvers<void>();
	let rulesReady = false;
	let childHits = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt") {
				await seedRequested.promise;
				rulesReady = true;
				return new Response("User-agent: *\nDisallow: /docs/child");
			}
			if (path === "/docs/") {
				seedRequested.resolve();
				return html("Docs", '<a href="/docs/child">Child</a>');
			}
			if (path === "/docs/child") childHits++;
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => {
		seedRequested.resolve();
		server.stop(true);
	});
	allowTestOrigin(server.url.origin);
	const result = await capture({
		url: `${server.url.origin}/docs/`,
		outDir: await tempDir("parallel-seed"),
		max: 2,
		timeoutMs: 500,
	});
	expect(rulesReady).toBe(true);
	expect(result.summary.robots?.unavailable).toBeUndefined();
	expect(result.summary.written).toBe(1);
	expect(childHits).toBe(0);
});
