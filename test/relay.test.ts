import { expect, onTestFinished, test } from "bun:test";
import { fetchText } from "../src/fetch/fetcher.ts";
import { ChromiumRenderer } from "../src/render/chromium.ts";
import { type Call, FakeView, rendering } from "./fake-view.ts";
import { allowTestOrigin, okFetch } from "./fixtures.ts";

// Chrome has no network of its own: every request it makes pauses for
// DocSnap, which refuses it or fetches it and answers with the response.

const script = "console.log('relayed')";
const blocked = {
	method: "Fetch.failRequest",
	params: { errorReason: "BlockedByClient" },
};

// A public site, as far as the relay can tell, that records each request.
function site() {
	const requests: Array<{
		method: string;
		path: string;
		headers: Record<string, string>;
	}> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push({
				method: request.method,
				path,
				headers: Object.fromEntries(request.headers),
			});
			if (path === "/robots.txt")
				return new Response("User-agent: *\nDisallow: /private\n");
			if (path === "/guide")
				return new Response("<main><h1>Guide</h1></main>", {
					headers: { "content-type": "text/html" },
				});
			if (path === "/download")
				return new Response("bytes", {
					headers: { "content-disposition": "attachment; filename=a.bin" },
				});
			const headers = new Headers({
				"content-type": "text/javascript",
				"x-served-by": "site",
			});
			headers.append("set-cookie", "a=1");
			headers.append("set-cookie", "b=2");
			return new Response(script, { headers });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	allowTestOrigin(origin);
	return { origin, requests };
}

const base64 = (text: string) => Buffer.from(text).toString("base64");

test("refuses Chrome's requests outside a render", async () => {
	const view = new FakeView();
	const renderer = new ChromiumRenderer(view, rendering());
	try {
		expect(
			await view.pause({ url: "https://docs.example.com/app.js" }),
		).toMatchObject(blocked);
	} finally {
		await renderer.close();
	}
});

test("relays a page's requests without its credentials or hop-by-hop headers", async () => {
	const { origin, requests } = site();
	const settings = rendering();
	const view = new FakeView(`${origin}/guide`);
	const renderer = new ChromiumRenderer(view, settings);
	let answer: Call | undefined;
	view.loading = async () => {
		answer = await view.pause({
			url: `${origin}/app.js`,
			headers: {
				Authorization: "Bearer secret",
				"Proxy-Authorization": "Basic secret",
				"X-HTTP-Method-Override": "DELETE",
				"User-Agent": "HeadlessChrome",
				Referer: `${origin}/guide`,
			},
		});
	};
	try {
		const result = await renderer.renderPage(
			okFetch(`${origin}/guide`, "<main>Loading</main>"),
		);
		expect(result).toMatchObject({ ok: true, metrics: { truncated: false } });
		expect(answer).toMatchObject({
			method: "Fetch.fulfillRequest",
			params: { responseCode: 200, body: base64(script) },
		});
		const headers = answer?.params["responseHeaders"];
		expect(headers).toEqual(
			expect.arrayContaining([
				{ name: "content-type", value: "text/javascript" },
				{ name: "x-served-by", value: "site" },
				{ name: "set-cookie", value: "a=1" },
				{ name: "set-cookie", value: "b=2" },
			]),
		);
		expect(headers).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "content-length" }),
			]),
		);
		const sent = requests.find((request) => request.path === "/app.js");
		expect(sent?.headers).toMatchObject({
			"user-agent": settings.userAgent,
			accept: "*/*",
			referer: `${origin}/guide`,
		});
		for (const name of [
			"authorization",
			"proxy-authorization",
			"x-http-method-override",
		])
			expect(sent?.headers).not.toHaveProperty(name);
	} finally {
		await renderer.close();
	}
});

test("refuses what a render may not fetch", async () => {
	const { origin, requests } = site();
	const view = new FakeView(`${origin}/guide`);
	const renderer = new ChromiumRenderer(view, rendering());
	let answers: Call[] = [];
	view.loading = async () => {
		answers = await Promise.all([
			view.pause({ url: `${origin}/app.js`, method: "POST" }),
			view.pause({ url: `${origin}/account/login` }),
			view.pause({ url: `${origin}/private/app.js` }),
			view.pause({ url: `${origin}/app.js`, resourceType: "Image" }),
			view.pause({ url: `${origin}/app.js`, resourceType: "Other" }),
			view.pause({ url: "http://10.0.0.1/app.js" }),
			view.pause({ url: `${origin}/download` }),
		]);
	};
	try {
		const result = await renderer.renderPage(
			okFetch(`${origin}/guide`, "<main>Loading</main>"),
		);
		expect(result.ok).toBe(true);
		expect(answers).toHaveLength(7);
		for (const answer of answers) expect(answer).toMatchObject(blocked);
		expect(
			requests.filter(
				(request) =>
					request.method !== "GET" ||
					request.path.includes("login") ||
					request.path.startsWith("/private"),
			),
		).toEqual([]);
	} finally {
		await renderer.close();
	}
});

test("relays a worker's script, which Chrome announced as a script", async () => {
	const { origin } = site();
	const view = new FakeView(`${origin}/guide`);
	const renderer = new ChromiumRenderer(view, rendering());
	let answer: Call | undefined;
	view.loading = async () => {
		view.emit("Network.requestWillBeSent", {
			requestId: "worker",
			type: "Script",
		});
		answer = await view.pause({
			url: `${origin}/app.js`,
			resourceType: "Other",
			networkId: "worker",
		});
	};
	try {
		await renderer.renderPage(
			okFetch(`${origin}/guide`, "<main>Loading</main>"),
		);
		expect(answer).toMatchObject({
			method: "Fetch.fulfillRequest",
			params: { responseCode: 200, body: base64(script) },
		});
	} finally {
		await renderer.close();
	}
});

test("answers Chrome's first document request with the fetched shell", async () => {
	const { origin, requests } = site();
	const settings = rendering();
	const shell = await fetchText(`${origin}/guide`, settings);
	const view = new FakeView(`${origin}/guide`);
	const renderer = new ChromiumRenderer(view, settings);
	let answer: Call | undefined;
	view.loading = async (url) => {
		answer = await view.pause({ url, resourceType: "Document" });
	};
	try {
		const result = await renderer.renderPage(shell, { explicitSeed: true });
		expect(result).toMatchObject({
			ok: true,
			result: { status: 200, contentType: shell.contentType },
		});
		expect(answer).toMatchObject({
			method: "Fetch.fulfillRequest",
			params: { responseCode: 200, body: base64(shell.body) },
		});
		// The site declared no charset; the text goes to Chrome as UTF-8,
		// and says so.
		expect(answer?.params["responseHeaders"]).toEqual(
			expect.arrayContaining([
				{ name: "content-type", value: "text/html; charset=utf-8" },
			]),
		);
		expect(
			requests.filter((request) => request.path === "/guide"),
		).toHaveLength(1);
	} finally {
		await renderer.close();
	}
});

test("refuses requests past a render's budget and says it was cut short", async () => {
	const { origin, requests } = site();
	const view = new FakeView(`${origin}/guide`);
	const renderer = new ChromiumRenderer(view, rendering());
	let last: Call | undefined;
	view.loading = async () => {
		// A text render may see 256 requests.
		for (let index = 0; index < 256; index++)
			await view.pause({ url: `${origin}/app.js`, method: "POST" });
		last = await view.pause({ url: `${origin}/app.js` });
	};
	try {
		const result = await renderer.renderPage(
			okFetch(`${origin}/guide`, "<main>Loading</main>"),
			{ explicitSeed: true },
		);
		expect(last).toMatchObject(blocked);
		expect(result).toMatchObject({ ok: true, metrics: { truncated: true } });
		expect(requests).toEqual([]);
	} finally {
		await renderer.close();
	}
});
