import { describe, expect, onTestFinished, test } from "bun:test";
import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { FailureKind } from "../src/core/types.ts";
import {
	FetchTimeoutError,
	ResponseTooLargeError,
} from "../src/fetch/errors.ts";
import { fetchText } from "../src/fetch/fetcher.ts";
import { failed, failureKind } from "../src/fetch/result.ts";
import { retryAtFromHeader, thrownFetchKind } from "../src/fetch/retry.ts";
import { UnsafeUrlError } from "../src/security/url.ts";
import { allowTestOrigin, testConfig } from "./fixtures.ts";

describe("FailureKind assignment", () => {
	test("does not retry a malformed compressed response", async () => {
		let requests = 0;
		const origin = serve(() => {
			requests++;
			return new Response("not gzip", {
				headers: { "content-type": "text/plain", "content-encoding": "gzip" },
			});
		});
		const result = await fetchText(
			origin,
			testConfig("unused", { seedUrl: origin }),
		);
		expect(result).toMatchObject({ ok: false, failureKind: "fetch" });
		expect(requests).toBe(1);
	});

	test("shares one request budget across HTTP and meta refresh redirects", async () => {
		let requests = 0;
		const origin = serve((request) => {
			requests++;
			const [stage, hop] = new URL(request.url).pathname
				.slice(1)
				.split("/")
				.map(Number);
			return hop! < 4
				? new Response(null, {
						status: 302,
						headers: { location: `/${stage}/${hop! + 1}` },
					})
				: new Response(
						`<html><head><meta http-equiv="refresh" content="0;url=/${stage! + 1}/0"></head><body>Redirecting</body></html>`,
						{ headers: { "content-type": "text/html" } },
					);
		});
		const result = await fetchText(
			`${origin}/0/0`,
			testConfig("unused", { seedUrl: `${origin}/0/0` }),
		);
		expect(result).toMatchObject({
			ok: false,
			failureKind: "fetch",
			error: "request attempt limit reached",
		});
		expect(requests).toBe(16);
	});

	test.each([
		[404, "not_found"],
		[410, "not_found"],
		[401, "blocked"],
		[403, "blocked"],
		[429, "http"],
		[400, "http"],
	] as const)("maps HTTP %i to %s", async (status, kind) => {
		const origin = serve(() => new Response("nope", { status }));
		await expectKind(`${origin}/page`, kind, { status });
	});

	test("keeps a robots-denied markdown fallback blocked over the original 404", async () => {
		const origin = serve(() => new Response("missing", { status: 404 }));
		const result = await fetchText(
			`${origin}/page.md`,
			testConfig("unused", { seedUrl: `${origin}/page.md` }),
			{ accept: "text/markdown", gate: () => false },
		);
		expect(result).toMatchObject({
			ok: false,
			status: 404,
			failureKind: "blocked",
			error: "blocked by robots.txt",
		});
	});

	test("labels a client challenge blocked even when the status is 200", async () => {
		const origin = serve(
			() =>
				new Response("challenge", {
					headers: { "x-amzn-waf-action": "challenge" },
				}),
		);
		await expectKind(origin, "blocked");
	});

	test("labels a chunked body over the budget too_large", async () => {
		const origin = await serveHttp((_request, response) => {
			response.writeHead(200, {
				"content-type": "text/plain",
				"transfer-encoding": "chunked",
			});
			response.end("x".repeat(4096));
		});
		await expectKind(origin, "too_large", { maxBytes: 64 });
	});

	test("labels an unsupported redirect scheme unsafe_url", async () => {
		const origin = serve(
			() =>
				new Response(null, {
					status: 302,
					headers: { location: "file:///etc/passwd" },
				}),
		);
		await expectKind(origin, "unsafe_url");
	});

	test("labels a redirect loop http", async () => {
		const origin = serve(
			() =>
				new Response(null, {
					status: 302,
					headers: { location: "/loop" },
				}),
		);
		await expectKind(`${origin}/loop`, "http", { status: 302 });
	});

	test("labels a hung request timeout", async () => {
		const origin = await serveHttp(() => {});
		await expectKind(origin, "timeout", { timeoutMs: 50 });
	});

	test("keeps reading a slow body that never goes idle", async () => {
		const origin = await serveHttp((_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			let sent = 0;
			const timer = setInterval(() => {
				response.write("x".repeat(8 * 1024));
				if (++sent === 40) {
					clearInterval(timer);
					response.end();
				}
			}, 15);
		});
		const result = await fetchText(
			origin,
			testConfig("unused", { seedUrl: origin, timeoutMs: 200 }),
			{ accept: "text/plain" },
		);
		expect(result.ok).toBe(true);
		expect(result.body.length).toBe(40 * 8 * 1024);
	});

	test("times out a body that stalls after its headers", async () => {
		const origin = await serveHttp((_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			response.write("partial");
		});
		const result = await fetchText(
			origin,
			testConfig("unused", { seedUrl: origin, timeoutMs: 80 }),
			{ accept: "text/plain" },
		);
		expect(result).toMatchObject({ ok: false, failureKind: "timeout" });
		if (result.ok) return;
		expect(result.error).toContain("no data for");
	});

	test("retries a timed-out request once", async () => {
		let requests = 0;
		const origin = await serveHttp((_request, response) => {
			requests++;
			if (requests === 1) return;
			response.writeHead(200, { "content-type": "text/plain" });
			response.end("second try");
		});
		const result = await fetchText(
			origin,
			testConfig("unused", { seedUrl: origin, timeoutMs: 80 }),
			{ accept: "text/plain" },
		);
		expect(result.ok).toBe(true);
		expect(result.body).toBe("second try");
		expect(requests).toBe(2);
	});

	test("labels a refused connection fetch", async () => {
		await expectKind(closedOrigin(), "fetch");
	});
});

describe("chromium status helper", () => {
	test.each([
		[404, "HTTP 404", "not_found"],
		[410, "HTTP 410", "not_found"],
		[401, "HTTP 401", "blocked"],
		[403, "HTTP 403", "blocked"],
		[429, "HTTP 429", "http"],
		[500, "HTTP 500", "http"],
		[0, "HTTP 0", "fetch"],
	] as const)("maps %i without sniffing %s", (status, _error, kind) => {
		expect(failureKind(status)).toBe(kind);
	});

	test("does not classify from the error string", () => {
		expect(failureKind(404)).toBe("not_found");
		expect(failureKind(0)).toBe("fetch");
		expect(failureKind(200)).toBe("http");
	});
});

describe("thrown fetch kind", () => {
	test("classifies by error type, never by message", () => {
		expect(thrownFetchKind(new FetchTimeoutError("request timed out"))).toBe(
			"timeout",
		);
		expect(thrownFetchKind(new ResponseTooLargeError(12))).toBe("too_large");
		expect(
			thrownFetchKind(
				new UnsafeUrlError("private or internal IP addresses are not allowed"),
			),
		).toBe("unsafe_url");
		for (const message of [
			"request timed out",
			"response exceeds 12 bytes",
			"private or internal IP addresses are not allowed",
			"ECONNREFUSED",
		]) {
			expect(thrownFetchKind(new Error(message))).toBe("fetch");
		}
	});
});

test("normalizes valid Retry-After values to one absolute time", () => {
	const now = Date.parse("2026-08-26T12:00:00.000Z");
	expect(retryAtFromHeader("120", now)).toBe("2026-08-26T12:02:00.000Z");
	expect(retryAtFromHeader("Wed, 21 Oct 2015 07:28:00 GMT", now)).toBe(
		"2015-10-21T07:28:00.000Z",
	);
	for (const invalid of ["-1", "later", "Infinity", "1e30"]) {
		expect(retryAtFromHeader(invalid, now)).toBeUndefined();
	}
});

test("failed records the caller kind instead of sniffing the error", () => {
	expect(
		failed(
			"https://docs.example.com/page.md",
			"https://docs.example.com/page",
			404,
			"blocked by robots.txt",
			"blocked",
		),
	).toMatchObject({
		ok: false,
		status: 404,
		failureKind: "blocked",
	});
});

async function expectKind(
	url: string,
	kind: FailureKind,
	overrides: {
		status?: number;
		maxBytes?: number;
		timeoutMs?: number;
	} = {},
) {
	const result = await fetchText(
		url,
		testConfig("unused", {
			seedUrl: url,
			maxBytes: overrides.maxBytes ?? 1024 * 1024,
			timeoutMs: overrides.timeoutMs ?? 1_000,
		}),
		{ accept: "text/html" },
	);
	expect(result.ok).toBe(false);
	if (result.ok) return;
	expect(result.failureKind).toBe(kind);
	if (overrides.status !== undefined) {
		expect(result.status).toBe(overrides.status);
	}
}

function serve(fetch: (request: Request) => Response | Promise<Response>) {
	const server = Bun.serve({ port: 0, fetch });
	onTestFinished(() => server.stop(true));
	const origin = `http://127.0.0.1:${server.port}`;
	allowTestOrigin(origin);
	return origin;
}

function closedOrigin() {
	const server = Bun.serve({
		port: 0,
		fetch: () => new Response("unused"),
	});
	const origin = `http://127.0.0.1:${server.port}`;
	server.stop(true);
	allowTestOrigin(origin);
	return origin;
}

async function serveHttp(
	handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
	const server = createServer(handler);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	onTestFinished(async () => {
		server.closeAllConnections();
		const stopped = once(server, "close");
		server.close();
		await stopped;
	});
	const address = server.address();
	if (!address || isSocketPath(address)) {
		throw new Error("missing test server address");
	}
	const origin = `http://127.0.0.1:${address.port}`;
	allowTestOrigin(origin);
	return origin;
}

function isSocketPath(address: string | AddressInfo): address is string {
	return typeof address === "string";
}
