import { describe, expect, onTestFinished, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { crawl } from "../src/crawl/crawl.ts";
import {
	type Cookie,
	cookieHeader,
	storeCookies,
} from "../src/fetch/cookies.ts";
import { fetchText } from "../src/fetch/fetcher.ts";
import { requestPublicHttp } from "../src/fetch/transport.ts";
import { inspect } from "../src/read/inspect.ts";
import { createChromeSession } from "../src/render/session.ts";
import { allowTestOrigin, collect, okFetch, testSettings } from "./fixtures.ts";

test("keeps response cookies on the exact host", () => {
	const cookies: Cookie[] = [];
	storeCookies(cookies, "https://attacker.com.tr/start", {
		url: "https://attacker.com.tr/start",
		status: 200,
		headers: new Headers({
			"set-cookie": "choice=attacker; Domain=com.tr; Secure",
		}),
		body: new Uint8Array(),
	});
	expect(cookieHeader(cookies, "https://attacker.com.tr/next")).toBe(
		"choice=attacker",
	);
	expect(cookieHeader(cookies, "https://victim.com.tr/")).toBe("");
	expect(cookieHeader(cookies, "http://attacker.com.tr/")).toBe("");
	storeCookies(cookies, "https://attacker.com.tr/private/start", {
		url: "https://attacker.com.tr/private/start",
		status: 200,
		headers: new Headers({ "set-cookie": "session=private; Path=/private" }),
		body: new Uint8Array(),
	});
	expect(cookieHeader(cookies, "https://attacker.com.tr/public")).toBe(
		"choice=attacker",
	);
	expect(cookieHeader(cookies, "https://attacker.com.tr/private/next")).toBe(
		"session=private; choice=attacker",
	);
});

describe("redirect target safety", () => {
	test("applies crawl path filters to where a discovered page landed", async () => {
		const filters = { include: ["/docs/**"], exclude: ["/private/**"] };
		const fetched = okFetch(
			"https://docs.example.com/docs/app",
			`<main><h1>Private</h1><p>${"Private documentation. ".repeat(10)}</p></main>`,
			{
				finalUrl: "https://docs.example.com/private/secret",
				redirects: [
					{
						from: "https://docs.example.com/docs/app",
						to: "https://docs.example.com/private/secret",
						type: "client",
					},
				],
			},
		);
		const inspectAs = (wasSeed: boolean) =>
			inspect(
				{
					url: "https://docs.example.com/docs/app",
					source: wasSeed ? "seed" : "crawl",
					...(wasSeed ? { wasSeed: true as const } : {}),
					fetched,
				},
				testSettings(),
				{ chrome: createChromeSession(1_000), filters },
			);

		expect((await inspectAs(false)).record).toMatchObject({
			ok: false,
			failureKind: "blocked",
			finalUrl: "https://docs.example.com/private/secret",
			error: "redirected to a path excluded by crawl filters",
		});
		// The explicit seed is read wherever it lands.
		expect((await inspectAs(true)).record.ok).toBe(true);
	});

	test("rejects discovered redirects into excluded paths", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/robots.txt")
					return new Response("User-agent: *\nAllow: /");
				if (path === "/docs/")
					return new Response(
						`<main><h1>Docs</h1><p>${"Useful public documentation. ".repeat(20)}</p><a href="/docs/allowed">Guide</a></main>`,
						{ headers: { "content-type": "text/html" } },
					);
				if (path === "/docs/allowed")
					return new Response(null, {
						status: 302,
						headers: { location: "/private/secret" },
					});
				if (path === "/private/secret")
					return new Response(
						`<main><h1>Secret</h1><p>${"Excluded documentation. ".repeat(20)}</p></main>`,
						{ headers: { "content-type": "text/html" } },
					);
				return new Response("not found", { status: 404 });
			},
		});
		onTestFinished(() => server.stop(true));
		const origin = server.url.origin;
		allowTestOrigin(origin);
		const run = crawl(`${origin}/docs/`, {
			max: 2,
			concurrency: 2,
			include: ["/docs/**"],
			exclude: ["/private/**"],
			render: "never",
		});
		const pages = await collect(run);

		expect(await run.summary).toMatchObject({ pages: 1, failed: 1 });
		expect(pages).toContainEqual(
			expect.objectContaining({
				ok: false,
				url: `${origin}/docs/allowed`,
				finalUrl: `${origin}/private/secret`,
				failureKind: "blocked",
				error: "redirected to a path excluded by crawl filters",
			}),
		);
	});

	test("forwards a cookie set by a redirect to the final response", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) =>
				new URL(request.url).pathname === "/start"
					? new Response(null, {
							status: 302,
							headers: {
								location: "/docs",
								"set-cookie": "variant=secret",
							},
						})
					: new Response(
							request.headers.get("cookie") === "variant=secret"
								? "personalized docs"
								: "public docs",
							{ headers: { "cache-control": "public, max-age=3600" } },
						),
		});
		const origin = `http://127.0.0.1:${server.port}`;
		allowTestOrigin(origin);
		try {
			const result = await fetchText(`${origin}/start`, testSettings(), {
				accept: "text/html",
			});
			expect(result.body).toBe("personalized docs");
		} finally {
			server.stop(true);
		}
	});

	test("closes redirect bodies instead of draining them in the background", async () => {
		let bodyClosed = () => {};
		const closed = new Promise<void>((resolve) => {
			bodyClosed = resolve;
		});
		const server = createServer((request, response) => {
			const timer = setInterval(() => response.write("redirect body\n"), 5);
			timer.unref();
			request.socket.on("close", () => {
				clearInterval(timer);
				bodyClosed();
			});
			response.writeHead(302, { location: "/next" });
			response.write("redirect body\n");
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || isSocketPath(address))
			throw new Error("missing test server address");
		const { port } = address;
		const origin = `http://127.0.0.1:${port}`;
		allowTestOrigin(origin);
		try {
			const response = await requestPublicHttp(
				`${origin}/redirect`,
				{ accept: "*/*", "user-agent": "docsnap-test" },
				testSettings(),
			);
			expect(response.status).toBe(302);
			expect(
				await Promise.race([
					closed.then(() => true),
					Bun.sleep(500).then(() => false),
				]),
			).toBe(true);
		} finally {
			server.closeAllConnections();
			const stopped = once(server, "close");
			server.close();
			await stopped;
		}
	});

	test("revalidates HTTP and refresh redirects before connecting", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) =>
				new URL(request.url).pathname === "/http"
					? new Response(null, {
							status: 302,
							headers: { location: "http://127.0.0.1:1/private" },
						})
					: new Response(
							'<meta http-equiv="refresh" content="0;url=http://127.0.0.1:1/private">',
							{ headers: { "content-type": "text/html" } },
						),
		});
		const origin = `http://127.0.0.1:${server.port}`;
		allowTestOrigin(origin);
		try {
			for (const path of ["/http", "/refresh"]) {
				const result = await fetchText(
					`${origin}${path}`,
					testSettings({ timeoutMs: 500 }),
					{
						accept: "text/html",
						gate: (url) => new URL(url).origin === origin,
					},
				);
				expect(result).toMatchObject({
					ok: false,
					failureKind: "unsafe_url",
				});
				if (!result.ok) expect(result.error).toContain("private");
			}
		} finally {
			server.stop(true);
		}
	});

	test("a run cancelled while a redirect's gate decides stops, not fails the page", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response(null, { status: 302, headers: { location: "/next" } }),
		});
		const origin = `http://127.0.0.1:${server.port}`;
		allowTestOrigin(origin);
		const run = new AbortController();
		const cancelled = new Error("run cancelled");
		try {
			const fetched = fetchText(
				`${origin}/start`,
				testSettings({ signal: run.signal }),
				{
					accept: "text/html",
					// Cancelled while robots.txt would still be loading.
					gate: () => {
						run.abort(cancelled);
						return new Promise<boolean>(() => {});
					},
				},
			);
			await expect(fetched).rejects.toBe(cancelled);
		} finally {
			server.stop(true);
		}
	});
});

function isSocketPath(address: string | AddressInfo): address is string {
	return typeof address === "string";
}
