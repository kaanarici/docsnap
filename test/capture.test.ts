import { expect, test } from "bun:test";
import type { JsonObject } from "../src/core/json.ts";
import type {
	CaptureFailure,
	PdfCapture,
	ScreenshotCapture,
	Settings,
} from "../src/core/types.ts";
import { inspect } from "../src/read/inspect.ts";
import { pageWarnings, toPage } from "../src/read/page.ts";
import {
	closeChromeSession,
	createChromeSession,
} from "../src/render/session.ts";
import type { CaptureRequest } from "../src/render/snapshot.ts";
import { FakeView, fakeRenderer, rendering } from "./fake-view.ts";
import { okFetch, serve } from "./fixtures.ts";

const url = "https://docs.example.com/guide";
const html = `<html><body><main><h1>Guide</h1><p>${"Readable guide text. ".repeat(12)}</p></main></body></html>`;
const bytes = (text: string) => ({
	data: Buffer.from(text).toString("base64"),
});

const tallPage: Record<string, JsonObject> = {
	"Page.getLayoutMetrics": { cssContentSize: { width: 900, height: 20_000 } },
	"Page.captureScreenshot": bytes("png bytes"),
	"Page.printToPDF": bytes("pdf bytes"),
};
const png: ScreenshotCapture = {
	ok: true,
	bytes: Buffer.from("png bytes"),
	truncated: { height: 16_384, pageHeight: 20_000 },
};
const pdf: PdfCapture = { ok: true, bytes: Buffer.from("pdf bytes") };

// A browser that renders pages but cannot print them.
class NoPrinter extends FakeView {
	override async cdp(method: string, params: JsonObject = {}) {
		if (method === "Page.printToPDF") throw new Error("Printing failed");
		return super.cdp(method, params);
	}
}

// Reads the guide, as read() does, with the captures asked for.
async function readGuide(
	view: FakeView | undefined,
	capture: CaptureRequest,
	settings: Settings = { ...rendering(), render: "auto" },
) {
	const chrome = createChromeSession(10_000);
	if (view) chrome.browser = fakeRenderer(view, settings);
	else chrome.unavailable = "no Chrome here";
	try {
		const inspection = await inspect(
			{ url, source: "seed", wasSeed: true, fetched: okFetch(url, html) },
			settings,
			{ chrome, capture },
		);
		if (!inspection.record.ok) throw new Error(inspection.record.error);
		return { inspection, page: toPage(inspection.record, inspection) };
	} finally {
		await closeChromeSession(chrome);
	}
}

test("screenshots the whole page at the viewport width, clipped past the cap", async () => {
	const view = new FakeView(url, tallPage);
	const renderer = fakeRenderer(view, rendering());
	try {
		const result = await renderer.renderPage(okFetch(url, html), {
			explicitSeed: true,
			capture: { screenshot: true },
		});
		if (!result.ok) throw new Error(result.error);
		expect(result.captures).toEqual({ screenshot: png });
		const methods = view.calls.map((call) => call.method);
		expect(
			view.calls.find((call) => call.method === "Page.captureScreenshot")
				?.params,
		).toEqual({
			format: "png",
			captureBeyondViewport: true,
			clip: { x: 0, y: 0, width: 1280, height: 16_384, scale: 1 },
		});
		expect(methods).not.toContain("Page.printToPDF");
	} finally {
		await renderer.close();
	}
});

test("prints a tagged PDF with an outline and backgrounds", async () => {
	const view = new FakeView(url, tallPage);
	const renderer = fakeRenderer(view, rendering());
	try {
		const result = await renderer.renderPage(okFetch(url, html), {
			explicitSeed: true,
			capture: { pdf: true },
		});
		if (!result.ok) throw new Error(result.error);
		expect(result.captures).toEqual({ pdf });
		expect(
			view.calls.find((call) => call.method === "Page.printToPDF")?.params,
		).toEqual({
			printBackground: true,
			generateTaggedPDF: true,
			generateDocumentOutline: true,
		});
		expect(view.calls.map((call) => call.method)).not.toContain(
			"Page.captureScreenshot",
		);
	} finally {
		await renderer.close();
	}
});

test("a capture Chrome cannot take says why, and leaves the render and the other capture", async () => {
	const renderer = fakeRenderer(new NoPrinter(url, tallPage), rendering());
	try {
		const result = await renderer.renderPage(okFetch(url, html), {
			explicitSeed: true,
			capture: { screenshot: true, pdf: true },
		});
		if (!result.ok) throw new Error(result.error);
		expect(result.result.body).toContain("Rendered docs");
		expect(result.captures).toEqual({
			screenshot: png,
			pdf: { ok: false, error: "Printing failed" },
		});
	} finally {
		await renderer.close();
	}
});

test("a read renders a readable page for its captures and keeps them", async () => {
	const { page } = await readGuide(new FakeView(url, tallPage), {
		screenshot: true,
		pdf: true,
	});
	expect(page.byteSource).toBe("chrome");
	expect(page.screenshot).toEqual(png);
	expect(page.pdf).toEqual(pdf);
	// The capture's limits are the page's too.
	expect(pageWarnings(page)).toEqual([
		"Screenshot shows the top 16384 of 20000 CSS pixels",
	]);
});

test("a screenshot is a request for Chrome, whatever the render mode", async () => {
	// Reading never goes through Chrome here; the capture still does.
	const settings: Settings = { ...rendering(), render: "never" };
	const { inspection } = await readGuide(
		new FakeView(url, tallPage),
		{ screenshot: true },
		settings,
	);
	expect(inspection.captures).toEqual({ screenshot: png });
});

test("a capture Chrome answers without bytes is missing, and says so", async () => {
	const { page } = await readGuide(
		new FakeView(url, {
			...tallPage,
			"Page.captureScreenshot": {},
			"Page.printToPDF": { data: "" },
		}),
		{ screenshot: true, pdf: true },
	);
	expect(page.screenshot).toEqual({
		ok: false,
		error: "Chrome returned no image",
	});
	expect(page.pdf).toEqual({ ok: false, error: "Chrome returned no PDF" });
	expect(pageWarnings(page)).toEqual([
		"Screenshot unavailable: Chrome returned no image",
		"PDF unavailable: Chrome returned no PDF",
	]);
});

test("a capture holds its bytes or why it is missing, never both", () => {
	const cut = {
		ok: true as const,
		bytes: new Uint8Array(1),
		truncated: { height: 1, pageHeight: 2 },
	};
	const failed = {
		ok: false as const,
		error: "Chrome unavailable",
		bytes: new Uint8Array(1),
	};
	// The type checker holds this, for values as well as literals.
	// @ts-expect-error A PDF is never cut short.
	const printed: PdfCapture = cut;
	// @ts-expect-error A capture that is missing has no bytes.
	const shot: ScreenshotCapture = failed;
	expect([printed, shot]).toHaveLength(2);
});

test("each capture a failed or impossible render cannot take says why", async () => {
	const failed = await readGuide(new FakeView(), {
		screenshot: true,
		pdf: true,
	});
	// The page is read without Chrome.
	expect(failed.page.byteSource).not.toBe("chrome");
	const renderFailed: CaptureFailure = {
		ok: false,
		error: "Chrome render failed: render unavailable",
	};
	expect(failed.page.screenshot).toEqual(renderFailed);
	expect(failed.page.pdf).toEqual(renderFailed);
	expect(pageWarnings(failed.page)).toEqual([
		"Screenshot unavailable: Chrome render failed: render unavailable",
		"PDF unavailable: Chrome render failed: render unavailable",
	]);
	const unavailable = await readGuide(undefined, { pdf: true });
	expect(unavailable.page.pdf).toEqual({
		ok: false,
		error: "Chrome unavailable: no Chrome here",
	});
	expect(unavailable.page).not.toHaveProperty("screenshot");
});

test("an app shell read through its Markdown copy is still screenshotted as the page", async () => {
	const { origin } = serve((path) =>
		path === "/guide.md"
			? new Response(`# Guide\n\n${"Readable guide text. ".repeat(12)}`, {
					headers: { "content-type": "text/markdown" },
				})
			: undefined,
	);
	const page = `${origin}/guide`;
	const shell =
		'<html><body><div id="root"></div><script src="/app.js"></script></body></html>';
	const settings: Settings = { ...rendering(), render: "never" };
	const chrome = createChromeSession(10_000);
	chrome.browser = fakeRenderer(new FakeView(page, tallPage), settings);
	try {
		const inspection = await inspect(
			{
				url: page,
				source: "seed",
				wasSeed: true,
				fetched: okFetch(page, shell),
			},
			settings,
			{ chrome, capture: { screenshot: true } },
		);
		if (!inspection.record.ok) throw new Error(inspection.record.error);
		// The text is the Markdown copy's; the screenshot is the page's.
		expect(inspection.record.sourceUrl).toBe(`${origin}/guide.md`);
		expect(inspection.captures).toEqual({ screenshot: png });
	} finally {
		await closeChromeSession(chrome);
	}
});

test("a capture that cannot happen says why on the page", async () => {
	const chrome = createChromeSession(10_000);
	try {
		const data = await inspect(
			{
				url: `${url}.json`,
				source: "seed",
				wasSeed: true,
				fetched: okFetch(`${url}.json`, '{"a":1}', {
					contentType: "application/json",
				}),
			},
			rendering(),
			{ chrome, capture: { screenshot: true } },
		);
		if (!data.record.ok) throw new Error(data.record.error);
		const notHtml: CaptureFailure = {
			ok: false,
			error: "the page is not HTML",
		};
		expect(data.captures).toEqual({ screenshot: notHtml });
		const page = toPage(data.record, data);
		expect(page.screenshot).toEqual(notHtml);
		expect(pageWarnings(page)).toEqual([
			"Screenshot unavailable: the page is not HTML",
		]);
	} finally {
		await closeChromeSession(chrome);
	}
});
