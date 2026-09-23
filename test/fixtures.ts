import { onTestFinished } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashContent } from "../src/core/hash.ts";
import { resolveSettings } from "../src/core/settings.ts";
import type {
	CrawlSettings,
	FetchResult,
	FetchSuccess,
	Page,
	ReadResult,
	Settings,
} from "../src/core/types.ts";
import { sectionsOf } from "../src/extract/headings.ts";
import { setTestOriginForTests } from "../src/security/url.ts";

export async function tempDir(label: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), `docsnap-${label}-`));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return root;
}

export function allowTestOrigin(...origins: string[]) {
	setTestOriginForTests(origins);
	onTestFinished(() => setTestOriginForTests(undefined));
}

// Settings for direct fetch, extraction, and render calls. Each call returns
// a fresh object: robots.txt and alternate support are cached per settings.
export function testSettings(overrides: Partial<Settings> = {}): Settings {
	return {
		...resolveSettings({
			userAgent: "docsnap-test/1.0",
			timeoutMs: 1_000,
			maxBytes: 1024 * 1024,
			render: "never",
			concurrency: 1,
		}),
		...overrides,
	};
}

export function testCrawlSettings(
	seedUrl: string,
	overrides: Partial<CrawlSettings> = {},
): CrawlSettings {
	return {
		...testSettings(),
		seedUrl,
		max: 10,
		include: [],
		exclude: [],
		...overrides,
	};
}

export function okFetch(
	url: string,
	body: string,
	overrides: Partial<Omit<FetchSuccess, "ok">> = {},
): FetchResult {
	return {
		ok: true,
		url,
		finalUrl: url,
		status: 200,
		contentType: "text/html",
		body,
		redirects: [],
		fetchedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

// A page as read() returns it, for writers that take pages directly.
export function testPage(
	url = "https://docs.example.com/docs/guide",
	markdown = "# Guide\n\nHash-verified documentation content.",
	overrides: Partial<Page> = {},
): Page {
	return {
		ok: true,
		url,
		finalUrl: url,
		status: 200,
		source: "crawl",
		redirects: [],
		fetchedAt: "2026-01-01T00:00:00.000Z",
		title: "Guide",
		markdown,
		links: [],
		sourceHash: hashContent(`<html>${markdown}</html>`),
		contentHash: hashContent(markdown),
		extractor: "markdown",
		extractorVersion: "docsnap@1.0.0",
		qualityReasons: [],
		contentTrust: "unverified_web",
		sections: sectionsOf(markdown),
		images: [],
		...overrides,
	};
}

export async function* streamOf(
	results: readonly ReadResult[],
): AsyncGenerator<ReadResult> {
	yield* results;
}

export type TestServer = { origin: string; requests: string[] };

// A local HTTP server allowed through the public-network check for one
// test. Paths the handler does not answer are 404s.
export function serve(
	handler: (
		path: string,
		request: Request,
	) => Response | undefined | Promise<Response | undefined>,
): TestServer {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			return (
				(await handler(path, request)) ??
				new Response("missing", { status: 404 })
			);
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	return { origin, requests };
}

export const htmlResponse = (html: string, init: ResponseInit = {}) =>
	new Response(html, {
		...init,
		headers: { "content-type": "text/html", ...init.headers },
	});

export const markdownResponse = (markdown: string) =>
	new Response(markdown, { headers: { "content-type": "text/markdown" } });

// A readable documentation page with a heading, prose, and optional links.
export const docPage = (title: string, links = "") =>
	htmlResponse(
		`<main><h1>${title}</h1><p>${`${title} documentation. `.repeat(6)}</p>${links}</main>`,
	);

export const linksTo = (...paths: string[]) =>
	paths.map((path) => `<a href="${path}">${path}</a>`).join("");

export async function collect<T>(pages: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const page of pages) out.push(page);
	return out;
}
