import { z } from "zod";
import { errorMessage } from "../core/errors.ts";
import { hashContent } from "../core/hash.ts";
import { artifactUrl } from "../core/identity.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseWith,
} from "../core/json.ts";
import { awaitWithSignal } from "../core/parallel.ts";
import { setOf } from "../core/text.ts";
import type { FetchResult, HeaderMap, Settings } from "../core/types.ts";
import { loadRobots, maxRobotsBytes, type Robots } from "../discover/robots.ts";
import { declaredCharset } from "../fetch/body.ts";
import { ResponseTooLargeError } from "../fetch/errors.ts";
import { responseHeadersFor } from "../fetch/fetcher.ts";
import { failureKind } from "../fetch/result.ts";
import { type BytePool, requestPublicHttp } from "../fetch/transport.ts";
import { validatePublicHttpUrl } from "../security/url.ts";
import {
	attachFrameSource,
	attachShadowSource,
	autoScrollExpression,
	blockerSource,
	frameShownSource,
	renderedPageExpression,
	shellStateExpression,
	visualReadyExpression,
} from "./page.ts";

export type BrowserView = {
	navigate(url: string): Promise<void>;
	cdp(method: string, params?: JsonObject): Promise<JsonObject>;
	evaluate(script: string): Promise<JsonValue | undefined>;
	addEventListener(
		type: `${string}.${string}`,
		listener: (event: { data: JsonObject }) => void,
	): void;
	close(): void;
};

const chromeFlags = [
	// Chrome resolves no hostname itself, so a request DocSnap does not
	// fulfill fails even if it escapes interception.
	"--host-resolver-rules=MAP * ~NOTFOUND",
	"--no-first-run",
	"--no-default-browser-check",
	"--disable-background-networking",
	"--disable-component-update",
	"--disable-component-extensions-with-background-pages",
	"--disable-default-apps",
	"--disable-extensions",
	"--disable-sync",
	"--disable-quic",
	"--disable-breakpad",
	// Every frame stays in the page's renderer. Chrome otherwise gives a
	// cross-site iframe its own process, whose requests bypass the page's
	// Fetch interception: they could only fail at the resolver, so the frame
	// rendered without its scripts, styles, and images, and stayed unreadable.
	// In-process, the page's interception relays them like its own.
	"--disable-site-isolation-trials",
	"--disable-features=ServiceWorker,SharedWorker,MediaRouter,OptimizationHints,Translate,Prerender2,IsolateOrigins,site-per-process",
	"--metrics-recording-only",
	"--mute-audio",
	"--hide-scrollbars",
];

// A desktop layout: pages lay out, lazy-load, and screenshot at this size.
const viewport = { width: 1280, height: 800 };
// Largest screenshot, in CSS pixels. Taller pages are clipped and say so.
const maxCaptureWidth = 4_096;
const maxCaptureHeight = 16_384;
const mib = 1024 * 1024;

// What one render may do. Screenshots and PDFs also need images and fonts,
// scroll longer, and wait for pixels, so they get larger caps; every cap is
// explicit.
type RenderBudget = {
	// Resource types DocSnap relays.
	types: ReadonlySet<string>;
	// Requests Chrome may make, blocked ones included.
	intercepted: number;
	// Requests relayed, and the origins they may come from.
	relayed: number;
	origins: number;
	// Aggregate bytes, and at most twice the per-response limit.
	bytes: number;
	// Relayed requests in flight at once.
	concurrency: number;
	// Auto-scroll time, then the longest wait for the network to go quiet.
	scrollMs: number;
	quietMs: number;
};
const textTypes = "Document Script Worker XHR Fetch Stylesheet";
// A documentation app loads 50 to 100 scripts and styles of its own before
// its embedded frames ask for theirs (MDN: 87).
const textBudget: RenderBudget = {
	types: setOf(textTypes),
	intercepted: 256,
	relayed: 160,
	origins: 32,
	bytes: 24 * mib,
	concurrency: 4,
	scrollMs: 1_500,
	quietMs: 1_000,
};
const visualBudget: RenderBudget = {
	types: setOf(`${textTypes} Image Font`),
	intercepted: 768,
	relayed: 256,
	origins: 64,
	bytes: 64 * mib,
	concurrency: 8,
	scrollMs: 5_000,
	quietMs: 3_000,
};
// Fonts and image decoding before a capture.
const visualReadyMs = 2_000;
// The network counts as quiet after this long with nothing in flight.
const quietWindowMs = 200;
// Embedded content read through DocSnap's isolated worlds.
const maxEmbeddedFrames = 8;
const maxClosedShadowRoots = 32;

const fetchPatterns = ["http://*", "https://*"].map((urlPattern) => ({
	urlPattern,
	requestStage: "Request",
}));
const blockedRequestHeaders = setOf(
	"accept-encoding authorization connection content-length host proxy-authorization proxy-connection transfer-encoding upgrade x-http-method x-http-method-override x-method-override",
);
const blockedResponseHeaders = setOf(
	"connection content-encoding content-length keep-alive proxy-authenticate proxy-authorization trailer transfer-encoding upgrade",
);
const maxAggregateRobotsRules = 20_000;
const sensitivePath =
	/\/(?:captcha|checkout|log-in|login|paywall|register|sign-in|sign-up|signin|signup)(?:\/|$)/i;

export type ChromiumRenderMetrics = {
	renderMs: number;
	truncated: boolean;
	// How far auto-scroll went and how much the page grew meanwhile.
	scroll?: {
		steps: number;
		startHeight: number;
		endHeight: number;
		bottom: boolean;
	};
	// Images on the page before a capture, and how many had loaded.
	images?: { total: number; loaded: number };
	// Cross-origin frames and closed shadow roots read through DocSnap's
	// isolated worlds.
	frames?: number;
	closedShadowRoots?: number;
};

export type CaptureRequest = { screenshot?: boolean; pdf?: boolean };

// PNG and PDF bytes of the rendered page, and what limited them.
export type RenderCapture = {
	screenshot?: Uint8Array;
	pdf?: Uint8Array;
	warnings?: string[];
};

export type ChromiumRenderResult =
	| {
			ok: true;
			result: FetchResult;
			capture?: RenderCapture;
			metrics: ChromiumRenderMetrics;
	  }
	| {
			ok: false;
			kind: "timeout" | "render";
			error: string;
			metrics: ChromiumRenderMetrics;
	  };

type ChromiumOpenResult =
	| { ok: true; renderer: ChromiumRenderer }
	| { ok: false; error: string };
type Run = {
	shell: FetchResult;
	budget: RenderBudget;
	// Screenshots and PDFs need the images and fonts a text render skips.
	visual: boolean;
	shellFulfillment?: { contentType?: string };
	signal: AbortSignal;
	origins: Set<string>;
	robots: Map<string, Promise<Robots | undefined>>;
	scriptRequests: Set<string>;
	inflight: number;
	intercepted: number;
	requests: number;
	bytes: BytePool;
	robotRules: number;
	truncated: boolean;
	// Custom elements without an open shadow root, at the last settle check.
	closedHosts: number;
	scroll?: ChromiumRenderMetrics["scroll"];
	images?: ChromiumRenderMetrics["images"];
	frames?: number;
	closedShadowRoots?: number;
	frameId?: string;
	document?: { url: string; status: number; contentType: string };
};

export async function openChromiumRenderer(
	config: Settings,
): Promise<ChromiumOpenResult> {
	let view: Bun.WebView | undefined;
	let renderer: ChromiumRenderer | undefined;
	try {
		view = new Bun.WebView({
			backend: { type: "chrome", url: false, argv: chromeFlags },
			dataStore: "ephemeral",
			...viewport,
		});
		await view.navigate("about:blank");
		const current = view;
		const browser: BrowserView = {
			navigate: (url) => current.navigate(url),
			cdp: (method, params) => current.cdp<JsonObject>(method, params),
			evaluate: (script) => current.evaluate<JsonValue | undefined>(script),
			addEventListener: (type, listener) =>
				current.addEventListener(String(type), (event) => {
					const data = "data" in event ? event.data : undefined;
					if (data && typeof data === "object" && !Array.isArray(data))
						listener({ data: data as JsonObject });
				}),
			close: () => current.close(),
		};
		renderer = new ChromiumRenderer(browser, config);
		await renderer.start();
		return { ok: true, renderer };
	} catch (error) {
		if (renderer) await renderer.close();
		else view?.close();
		return {
			ok: false,
			error: errorMessage(error),
		};
	}
}
export class ChromiumRenderer {
	private run: Run | undefined;
	private closed = false;
	private ready: Promise<void> | undefined;
	private readonly dirtyOrigins = new Set<string>();
	private active = 0;
	private readonly waiters: Array<() => void> = [];
	private cdpQueue: Promise<void> = Promise.resolve();
	private evaluationQueue: Promise<void> = Promise.resolve();
	constructor(
		private readonly view: BrowserView,
		private readonly config: Settings,
	) {
		view.addEventListener("Network.requestWillBeSent", (event) =>
			this.onRequest(event.data),
		);
		view.addEventListener("Fetch.requestPaused", (event) => {
			void this.onPaused(event.data);
		});
	}

	start() {
		if (!this.ready) this.ready = this.configure();
		return this.ready;
	}

	async renderPage(
		shell: FetchResult,
		options: {
			signal?: AbortSignal;
			explicitSeed?: boolean;
			capture?: CaptureRequest;
			// Whole-render limit; the configured timeout by default.
			timeoutMs?: number;
		} = {},
	): Promise<ChromiumRenderResult> {
		const started = performance.now();
		if (this.closed)
			return this.failure("render", "Renderer is closed", started);
		if (this.run) return this.failure("render", "Renderer is busy", started);
		if (!shell.ok || !shell.body) {
			return this.failure("render", "Fetched HTML required", started);
		}
		const startUrl = shell.redirects?.length ? shell.url : shell.finalUrl;
		const unsafe =
			validatePublicHttpUrl(shell.finalUrl) ?? validatePublicHttpUrl(startUrl);
		if (unsafe)
			return this.failure("render", `Unsafe render URL: ${unsafe}`, started);

		const controller = new AbortController();
		const timeout = AbortSignal.timeout(
			options.timeoutMs ?? this.config.timeoutMs,
		);
		const signals = [controller.signal, timeout];
		if (options.signal) signals.push(options.signal);
		const fulfillment = responseHeadersFor(shell) && shellFulfillment(shell);
		const visual = Boolean(options.capture?.screenshot || options.capture?.pdf);
		const budget = visual ? visualBudget : textBudget;
		const run: Run = {
			shell,
			budget,
			visual,
			signal: AbortSignal.any(signals),
			inflight: 0,
			intercepted: 0,
			origins: new Set(),
			robots: new Map(),
			scriptRequests: new Set(),
			requests: 0,
			bytes: {
				remaining: Math.min(this.config.maxBytes * 2, budget.bytes),
			},
			robotRules: 0,
			truncated: false,
			closedHosts: 0,
		};
		if (fulfillment) run.shellFulfillment = fulfillment;
		this.run = run;
		try {
			await this.prepare(run.signal);
			await awaitWithSignal(this.view.navigate(startUrl), run.signal);
			await this.settle(run);
			await this.reveal(run);
			const page = await this.serialize(run);
			if (page?.[3]) throw new Error(`Rendered page exceeds ${page[3]}`);
			if (page && page[2] > this.config.maxBytes) {
				throw new Error(`Rendered page exceeds ${this.config.maxBytes} bytes`);
			}
			if (!page?.[0]) throw new Error("Rendered page was empty");
			const finalUrl = artifactUrl(page[1]);
			if (!finalUrl || validatePublicHttpUrl(finalUrl))
				throw new Error("Rendered page ended at an unsafe URL");
			if (!options.explicitSeed) {
				const robots = await this.robotsFor(run, new URL(finalUrl).origin);
				if (!robots?.allowed(finalUrl))
					throw new Error("Rendered page ended at a robots-disallowed URL");
			}
			const document =
				run.document && artifactUrl(run.document.url) === finalUrl
					? run.document
					: shell;
			const redirects = [...(shell.redirects ?? [])];
			const from = artifactUrl(shell.finalUrl);
			if (from && from !== finalUrl) {
				redirects.push({ from, to: finalUrl, type: "client" });
			}
			const rendered = {
				...shell,
				finalUrl,
				body: page[0],
				sourceHash: hashContent(page[0]),
				status: document.status,
				contentType: document.contentType,
				redirects,
			};
			const result: FetchResult =
				document.status >= 200 && document.status <= 299
					? rendered
					: {
							...rendered,
							ok: false,
							error: `HTTP ${document.status}`,
							failureKind: failureKind(document.status),
						};
			const capture = options.capture
				? await this.capture(options.capture, run.signal)
				: undefined;
			return {
				ok: true,
				result,
				...(capture ? { capture } : {}),
				metrics: this.metrics(performance.now() - started, run),
			};
		} catch (error) {
			const timeout = run.signal.aborted;
			return this.failure(
				timeout ? "timeout" : "render",
				timeout ? "Chromium render timed out" : errorMessage(error),
				started,
				run,
			);
		} finally {
			controller.abort();
			for (let waits = 0; run.inflight > 0 && waits < 10; waits++)
				await Bun.sleep(50);
			for (const origin of run.origins) this.dirtyOrigins.add(origin);
			for (const url of [shell.finalUrl, startUrl]) {
				const parsed = URL.parse(url);
				if (parsed) this.dirtyOrigins.add(parsed.origin);
			}
			if (!(await this.reset())) await this.close();
			if (this.run === run) this.run = undefined;
		}
	}

	async close() {
		if (this.closed) return;
		this.closed = true;
		this.view.close();
	}

	private onRequest(params: JsonObject) {
		if (params["type"] === "Script")
			this.run?.scriptRequests.add(String(params["requestId"]));
	}

	private async onPaused(params: JsonObject) {
		const run = this.run;
		const requestId = String(params["requestId"]);
		if (!run) {
			await this.block(requestId).catch(() => undefined);
			return;
		}
		const request = parseWith(pausedRequestSchema, params["request"]);
		if (!request) {
			await this.block(requestId, run.signal).catch(() => undefined);
			return;
		}
		const type = String(params["resourceType"] ?? "Other");
		if (type === "Document" && !run.frameId)
			run.frameId = String(params["frameId"] ?? "");
		const workerScript = run.scriptRequests.delete(
			String(params["networkId"] ?? ""),
		);
		run.intercepted++;
		run.inflight++;
		try {
			if (
				run.shellFulfillment &&
				params["frameId"] === run.frameId &&
				type === "Document" &&
				request.method === "GET" &&
				request.url === run.shell.finalUrl
			) {
				const { contentType } = run.shellFulfillment;
				delete run.shellFulfillment;
				const headers = responseHeadersFor(run.shell)!;
				run.document = {
					url: request.url,
					status: run.shell.status,
					contentType: run.shell.contentType,
				};
				await this.send(
					"Fetch.fulfillRequest",
					{
						requestId,
						responseCode: run.shell.status,
						responseHeaders: responseHeaderList(headers, contentType),
						body: Buffer.from(run.shell.body).toString("base64"),
					},
					run.signal,
				);
				return;
			}
			const parsed = URL.parse(request.url);
			const { budget } = run;
			if (
				run.intercepted > budget.intercepted ||
				request.method !== "GET" ||
				(!budget.types.has(type) && !(type === "Other" && workerScript)) ||
				!parsed ||
				validatePublicHttpUrl(request.url) ||
				sensitivePath.test(parsed.pathname)
			) {
				if (run.intercepted > budget.intercepted) run.truncated = true;
				return void (await this.block(requestId, run.signal));
			}
			const headers = requestHeaders(request.headers, this.config.userAgent);
			const response = await this.limited(run, async () => {
				if (!this.reserveRelay(run, parsed.origin)) return;
				const robots = await this.robotsFor(run, parsed.origin);
				if (!robots?.allowed(request.url)) return;
				if (run.bytes.remaining <= 0) {
					run.truncated = true;
					return;
				}
				try {
					return await requestPublicHttp(request.url, headers, this.config, {
						signal: run.signal,
						pool: run.bytes,
					});
				} catch (error) {
					if (error instanceof ResponseTooLargeError) run.truncated = true;
					throw error;
				}
			});
			if (
				!response ||
				response.headers
					.get("content-disposition")
					?.toLowerCase()
					.includes("attachment")
			) {
				return void (await this.block(requestId, run.signal));
			}
			if (
				params["frameId"] === run.frameId &&
				type === "Document" &&
				(response.status < 300 || response.status > 399)
			) {
				run.document = {
					url: request.url,
					status: response.status,
					contentType:
						response.headers.get("content-type") ?? run.shell.contentType,
				};
			}
			await this.send(
				"Fetch.fulfillRequest",
				{
					requestId,
					responseCode: response.status,
					responseHeaders: responseHeaderList(response.headers),
					body: Buffer.from(response.body).toString("base64"),
				},
				run.signal,
			);
		} catch {
			await this.block(requestId, run.signal).catch(() => undefined);
		} finally {
			run.inflight--;
		}
	}

	// Scrolls through the page so lazy images and load-on-scroll content
	// arrive, then lets the requests that started finish. Before a screenshot
	// or PDF it also waits for fonts and decoded images and skips finite
	// animations to their end. A page that navigates away meanwhile is read
	// as it now stands.
	private async reveal(run: Run) {
		try {
			const scroll = parseWith(
				scrollSchema,
				await this.evaluate(
					autoScrollExpression(run.budget.scrollMs),
					run.signal,
				),
			);
			if (scroll) {
				const [steps, startHeight, endHeight, bottom] = scroll;
				run.scroll = { steps, startHeight, endHeight, bottom };
			}
			await this.networkQuiet(run, run.budget.quietMs);
			if (!run.visual) return;
			const images = parseWith(
				imagesSchema,
				await this.evaluate(visualReadyExpression(visualReadyMs), run.signal),
			);
			if (images) run.images = { total: images[0], loaded: images[1] };
		} catch (error) {
			if (run.signal.aborted) throw error;
		}
	}

	private async networkQuiet(run: Run, budgetMs: number) {
		const started = performance.now();
		let quietSince = started;
		for (let now = started; now - started < budgetMs; ) {
			run.signal.throwIfAborted();
			if (run.inflight > 0) quietSince = now;
			else if (now - quietSince >= quietWindowMs) return;
			await Bun.sleep(25);
			now = performance.now();
		}
		if (run.inflight > 0) run.truncated = true;
	}

	// The page's HTML. What the page's own world cannot reach (cross-origin
	// frames, closed shadow roots) is attached in an isolated world first;
	// when that fails, the page is read without it.
	private async serialize(run: Run) {
		const expression = renderedPageExpression(this.config.maxBytes);
		const world = await this.attachEmbedded(run).catch((error) => {
			if (run.signal.aborted) throw error;
			return undefined;
		});
		if (world !== undefined) {
			const page = parseWith(
				renderedPageSchema,
				await this.evaluateIn(world, expression, run.signal).catch(
					() => undefined,
				),
			);
			if (page?.[0] && !page[3]) return page;
			run.truncated = true;
			delete run.frames;
			delete run.closedShadowRoots;
		}
		return parseWith(
			renderedPageSchema,
			await this.evaluate(expression, run.signal),
		);
	}

	// Chrome keeps every frame in the page's renderer, so a cross-origin
	// frame is readable from an isolated world of its own. Each is
	// serialized there, deepest first, and its HTML attached to its <iframe>
	// in the world that serializes the parent document. Closed shadow roots,
	// found through the pierced DOM, are attached to their hosts the same
	// way. Page scripts never see these worlds. Returns the main frame's
	// world when anything was attached.
	private async attachEmbedded(run: Run): Promise<number | undefined> {
		const { signal } = run;
		const plan = framePlan(
			await this.send("Page.getFrameTree", {}, signal).catch(() => ({})),
		);
		if (!plan || (!plan.separate.length && run.closedHosts === 0)) return;
		const worlds = new Map<string, Promise<number>>();
		const world = (frameId: string) => {
			let context = worlds.get(frameId);
			if (!context) {
				context = this.isolatedWorld(frameId, signal);
				worlds.set(frameId, context);
			}
			return context;
		};
		const attempt = async (task: () => Promise<boolean>) => {
			try {
				return await task();
			} catch (error) {
				if (signal.aborted) throw error;
				return false;
			}
		};
		let closedShadowRoots = 0;
		if (run.closedHosts > 0) {
			const pierced = await this.send(
				"DOM.getDocument",
				{ depth: -1, pierce: true },
				signal,
			);
			for (const { host, root, frame } of closedRoots(
				pierced["root"],
				plan.main,
			)) {
				const attached = await attempt(async () => {
					const context = await world(plan.rootOf.get(frame) ?? plan.main);
					const [hostObject, rootObject] = await Promise.all([
						this.resolveNode(host, context, signal),
						this.resolveNode(root, context, signal),
					]);
					await this.send(
						"Runtime.callFunctionOn",
						{
							objectId: hostObject,
							functionDeclaration: attachShadowSource,
							arguments: [{ objectId: rootObject }],
						},
						signal,
					);
					return true;
				});
				if (attached) closedShadowRoots++;
			}
		}
		let frames = 0;
		let budget = Math.floor(this.config.maxBytes / 2);
		for (const frame of plan.separate.slice(0, maxEmbeddedFrames)) {
			const attached = await attempt(async () => {
				const owner = await this.send(
					"DOM.getFrameOwner",
					{ frameId: frame.id },
					signal,
				);
				const backendNodeId = owner["backendNodeId"];
				if (typeof backendNodeId !== "number") return false;
				const ownerObject = await this.resolveNode(
					backendNodeId,
					await world(frame.host),
					signal,
				);
				const shown = await this.send(
					"Runtime.callFunctionOn",
					{
						objectId: ownerObject,
						functionDeclaration: frameShownSource,
						returnByValue: true,
					},
					signal,
				);
				const result = shown["result"];
				if (!isJsonObject(result) || result["value"] !== true) return false;
				const page = parseWith(
					renderedPageSchema,
					await this.evaluateIn(
						await world(frame.id),
						renderedPageExpression(budget),
						signal,
					),
				);
				if (!page?.[0] || page[3]) {
					run.truncated ||= Boolean(page?.[3]);
					return false;
				}
				budget -= page[2];
				await this.send(
					"Runtime.callFunctionOn",
					{
						objectId: ownerObject,
						functionDeclaration: attachFrameSource,
						arguments: [{ value: page[0] }],
					},
					signal,
				);
				return true;
			});
			if (attached) frames++;
		}
		if (plan.separate.length > maxEmbeddedFrames) run.truncated = true;
		if (frames) run.frames = frames;
		if (closedShadowRoots) run.closedShadowRoots = closedShadowRoots;
		return frames || closedShadowRoots ? world(plan.main) : undefined;
	}

	private async isolatedWorld(frameId: string, signal: AbortSignal) {
		const world = await this.send(
			"Page.createIsolatedWorld",
			{ frameId, worldName: "docsnap" },
			signal,
		);
		const context = world["executionContextId"];
		if (typeof context !== "number") throw new Error("No isolated world");
		return context;
	}

	private async resolveNode(
		backendNodeId: number,
		executionContextId: number,
		signal: AbortSignal,
	) {
		const resolved = await this.send(
			"DOM.resolveNode",
			{ backendNodeId, executionContextId },
			signal,
		);
		const object = resolved["object"];
		const objectId = isJsonObject(object) ? object["objectId"] : undefined;
		if (typeof objectId !== "string") throw new Error("Node not resolved");
		return objectId;
	}

	private async capture(
		wanted: CaptureRequest,
		signal: AbortSignal,
	): Promise<RenderCapture> {
		const capture: RenderCapture = {};
		if (wanted.screenshot) {
			const metrics = await this.send("Page.getLayoutMetrics", {}, signal);
			const size = isJsonObject(metrics["cssContentSize"])
				? metrics["cssContentSize"]
				: {};
			// The whole page at the viewport's width; wider content keeps its
			// width, up to the cap.
			const width = Math.min(
				maxCaptureWidth,
				Math.max(viewport.width, Math.ceil(Number(size["width"]) || 0)),
			);
			const pageHeight = Math.ceil(Number(size["height"]) || viewport.height);
			const height = Math.min(maxCaptureHeight, pageHeight);
			const shot = await this.send(
				"Page.captureScreenshot",
				{
					format: "png",
					captureBeyondViewport: true,
					clip: { x: 0, y: 0, width, height, scale: 1 },
				},
				signal,
			);
			if (typeof shot["data"] === "string")
				capture.screenshot = Buffer.from(shot["data"], "base64");
			if (pageHeight > height) {
				capture.warnings ??= [];
				capture.warnings.push(
					`Screenshot shows the top ${height} of ${pageHeight} CSS pixels`,
				);
			}
		}
		if (wanted.pdf) {
			const pdf = await this.send(
				"Page.printToPDF",
				{
					printBackground: true,
					generateTaggedPDF: true,
					generateDocumentOutline: true,
				},
				signal,
			);
			if (typeof pdf["data"] === "string")
				capture.pdf = Buffer.from(pdf["data"], "base64");
		}
		return capture;
	}

	private async configure() {
		const signal = AbortSignal.timeout(15_000);
		await this.send("Network.enable", {}, signal);
		await this.send(
			"Network.setBlockedURLs",
			{ urls: ["ws://*", "wss://*", "file://*", "ftp://*"] },
			signal,
		);
		await this.send("Network.setBypassServiceWorker", { bypass: true }, signal);
		await this.send(
			"Network.setUserAgentOverride",
			{ userAgent: this.config.userAgent },
			signal,
		);
		await this.send("Fetch.enable", { patterns: fetchPatterns }, signal);
		await this.send("Page.enable", {}, signal);
		await this.send(
			"Page.addScriptToEvaluateOnNewDocument",
			{ source: blockerSource },
			signal,
		);
		await this.send(
			"Browser.setDownloadBehavior",
			{ behavior: "deny" },
			signal,
		);
		// Exactly the viewport: the window around it would take its own share.
		await this.send(
			"Emulation.setDeviceMetricsOverride",
			{ ...viewport, deviceScaleFactor: 1, mobile: false },
			signal,
		);
	}

	private async limited<T>(run: Run, task: () => Promise<T>): Promise<T> {
		while (
			this.active >= Math.min(this.config.concurrency, run.budget.concurrency)
		) {
			await awaitWithSignal(
				new Promise<void>((resolve) => this.waiters.push(resolve)),
				run.signal,
			);
		}
		this.active++;
		try {
			return await task();
		} finally {
			this.active--;
			for (const resolve of this.waiters.splice(0)) resolve();
		}
	}

	private reserveRelay(run: Run, origin: string) {
		if (
			run.requests >= run.budget.relayed ||
			(!run.origins.has(origin) && run.origins.size >= run.budget.origins)
		) {
			run.truncated = true;
			return false;
		}
		run.origins.add(origin);
		run.requests++;
		return true;
	}

	private robotsFor(run: Run, origin: string) {
		const existing = run.robots.get(origin);
		if (existing) return existing;
		const pending = this.loadRunRobots(run, origin);
		run.robots.set(origin, pending);
		return pending;
	}

	private async loadRunRobots(
		run: Run,
		origin: string,
	): Promise<Robots | undefined> {
		// A robots file costs the render its size limit, fetched or cached.
		const cost = Math.min(this.config.maxBytes, maxRobotsBytes);
		if (
			run.robotRules >= maxAggregateRobotsRules ||
			run.bytes.remaining < cost
		) {
			run.truncated = true;
			return;
		}
		run.bytes.remaining -= cost;
		const robots = await loadRobots(origin, this.config, run.signal);
		const rules = robots.allows.length + robots.disallows.length;
		if (run.robotRules + rules > maxAggregateRobotsRules) {
			run.truncated = true;
			return;
		}
		run.robotRules += rules;
		return robots;
	}

	private block(requestId: string, signal?: AbortSignal) {
		return this.send(
			"Fetch.failRequest",
			{ requestId, errorReason: "BlockedByClient" },
			signal,
		);
	}

	private async prepare(signal: AbortSignal) {
		await awaitWithSignal(this.start(), signal);
		await this.send("Network.clearBrowserCookies", {}, signal);
		await this.send("Network.clearBrowserCache", {}, signal);
		for (const origin of this.dirtyOrigins) {
			await this.send(
				"Storage.clearDataForOrigin",
				{ origin, storageTypes: "all" },
				signal,
			);
		}
		this.dirtyOrigins.clear();
	}

	private async reset() {
		if (this.closed) return false;
		try {
			await awaitWithSignal(
				this.view.navigate("about:blank"),
				AbortSignal.timeout(2_000),
			);
			return true;
		} catch {
			return false;
		}
	}

	private async settle(run: Run) {
		const started = performance.now();
		const budget = Math.min(4_000, this.config.timeoutMs);
		let stableSince = started;
		let fingerprint = -1;
		let readySince = 0;
		while (!run.signal.aborted) {
			const state = parseWith(
				shellStateSchema,
				await this.evaluate(shellStateExpression, run.signal),
			);
			const [
				ready,
				textLength,
				meaningful,
				loading,
				contentFingerprint,
				pendingFrames,
			] = state ?? [false, 0, 0, true, 0, 0];
			run.closedHosts = state?.[6] ?? 0;
			const now = performance.now();
			if (contentFingerprint !== fingerprint) {
				fingerprint = contentFingerprint;
				stableSince = now;
			}
			const substantive =
				textLength >= 80 && (meaningful > 0 || textLength >= 500);
			const captureReady =
				ready &&
				!loading &&
				substantive &&
				(pendingFrames === 0 || now - started >= 1_000);
			if (captureReady) readySince ||= now;
			else readySince = 0;
			if (
				captureReady &&
				now - stableSince >= 750 &&
				(run.inflight === 0 || now - readySince >= 3_000)
			) {
				if (run.inflight > 0 || pendingFrames > 0) run.truncated = true;
				return;
			}
			if (now - started >= budget && (run.inflight === 0 || run.visual)) {
				run.truncated = true;
				// Readable text, or pixels the caller asked for, beat waiting on.
				if (substantive || run.visual) return;
				throw new Error("Rendered page remained an app shell");
			}
			await Bun.sleep(50);
		}
		throw run.signal.reason;
	}

	private async evaluate(
		expression: string,
		signal: AbortSignal,
	): Promise<JsonValue | undefined> {
		const pending = this.evaluationQueue.then(() =>
			this.view.evaluate(expression),
		);
		this.evaluationQueue = pending.then(
			() => undefined,
			() => undefined,
		);
		return await awaitWithSignal(pending, signal);
	}

	// Evaluates in an isolated world; the expression must not wait on the
	// page, since Fetch fulfillment shares the CDP queue.
	private async evaluateIn(
		contextId: number,
		expression: string,
		signal: AbortSignal,
	): Promise<JsonValue | undefined> {
		const evaluated = await this.send(
			"Runtime.evaluate",
			{ contextId, expression, returnByValue: true },
			signal,
		);
		if (evaluated["exceptionDetails"] !== undefined)
			throw new Error("Isolated-world evaluation failed");
		const result = evaluated["result"];
		return isJsonObject(result) ? result["value"] : undefined;
	}

	private async send(
		method: string,
		params: JsonObject = {},
		signal?: AbortSignal,
	): Promise<JsonObject> {
		const pending = this.cdpQueue.then(() => this.view.cdp(method, params));
		this.cdpQueue = pending.then(
			() => undefined,
			() => undefined,
		);
		const value = await awaitWithSignal(
			pending,
			signal ?? AbortSignal.timeout(15_000),
		);
		if (!isJsonObject(value)) throw new Error(`CDP ${method}: invalid result`);
		return value;
	}

	private failure(
		kind: "timeout" | "render",
		error: string,
		started: number,
		run = this.run,
	): ChromiumRenderResult {
		return {
			ok: false,
			kind,
			error,
			metrics: this.metrics(performance.now() - started, run),
		};
	}

	private metrics(renderMs: number, run = this.run): ChromiumRenderMetrics {
		const metrics: ChromiumRenderMetrics = {
			renderMs,
			truncated: run?.truncated ?? false,
		};
		if (run?.scroll) metrics.scroll = run.scroll;
		if (run?.images) metrics.images = run.images;
		if (run?.frames) metrics.frames = run.frames;
		if (run?.closedShadowRoots)
			metrics.closedShadowRoots = run.closedShadowRoots;
		return metrics;
	}
}

// Frames the page's own serializer cannot reach because they are
// cross-origin to their parent, deepest first so a frame holds its own
// embeds before it is serialized. host is the frame whose world serializes
// the parent document; rootOf maps every frame to that serializing frame.
function framePlan(tree: JsonObject) {
	const node = tree["frameTree"];
	const frameOf = (value: JsonValue | undefined) => {
		const frame = isJsonObject(value) ? value["frame"] : undefined;
		if (!isJsonObject(frame) || typeof frame["id"] !== "string") return;
		return { id: frame["id"], origin: String(frame["securityOrigin"] ?? "") };
	};
	const main = frameOf(node);
	if (!main || !isJsonObject(node)) return;
	const separate: Array<{ id: string; host: string }> = [];
	const rootOf = new Map([[main.id, main.id]]);
	const visit = (parent: JsonObject, root: string, origin: string) => {
		for (const child of list(parent["childFrames"])) {
			const frame = frameOf(child);
			if (!frame || !isJsonObject(child)) continue;
			const own = frame.origin !== origin;
			rootOf.set(frame.id, own ? frame.id : root);
			visit(child, own ? frame.id : root, frame.origin);
			if (own) separate.push({ id: frame.id, host: root });
		}
	};
	visit(node, main.id, main.origin);
	return { main: main.id, separate, rootOf };
}

// Closed shadow roots in a pierced DOM tree, each with the frame whose
// document holds its host.
function closedRoots(document: JsonValue | undefined, mainFrame: string) {
	const found: Array<{ host: number; root: number; frame: string }> = [];
	const stack: Array<[JsonValue | undefined, string]> = [[document, mainFrame]];
	while (stack.length && found.length < maxClosedShadowRoots) {
		const [node, frame] = stack.pop()!;
		if (!isJsonObject(node)) continue;
		for (const shadow of list(node["shadowRoots"])) {
			if (!isJsonObject(shadow) || shadow["shadowRootType"] === "user-agent")
				continue;
			const host = node["backendNodeId"];
			const root = shadow["backendNodeId"];
			if (
				shadow["shadowRootType"] === "closed" &&
				typeof host === "number" &&
				typeof root === "number"
			)
				found.push({ host, root, frame });
			stack.push([shadow, frame]);
		}
		const frameId = node["frameId"];
		if (node["contentDocument"])
			stack.push([
				node["contentDocument"],
				typeof frameId === "string" ? frameId : frame,
			]);
		for (const child of list(node["children"])) stack.push([child, frame]);
	}
	return found;
}

function list(value: JsonValue | undefined): JsonValue[] {
	return Array.isArray(value) ? value : [];
}

const pausedRequestSchema = z.object({
	url: z.string(),
	method: z.string(),
	headers: z.record(z.string(), z.string()),
});
const renderedPageSchema = z.tuple([
	z.string(),
	z.string(),
	z.number(),
	z.string(),
]);
const shellStateSchema = z.tuple(
	[z.boolean(), z.number(), z.number(), z.boolean(), z.number(), z.number()],
	z.number(),
);
const scrollSchema = z.tuple([z.number(), z.number(), z.number(), z.boolean()]);
const imagesSchema = z.tuple([z.number(), z.number()]);

function requestHeaders(headers: Record<string, string>, userAgent: string) {
	const output: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		const normalized = name.toLowerCase();
		if (!blockedRequestHeaders.has(normalized)) output[normalized] = value;
	}
	output["user-agent"] = userAgent;
	output["accept"] ??= "*/*";
	return output;
}

function responseHeaderList(headers: HeaderMap, contentType?: string) {
	const output = [...headers.entries()].flatMap(([name, original]) => {
		const normalized = name.toLowerCase();
		if (blockedResponseHeaders.has(normalized) || normalized === "set-cookie")
			return [];
		const value =
			normalized === "content-type" && contentType ? contentType : original;
		return value ? [{ name: normalized, value }] : [];
	});
	if (contentType && !output.some(({ name }) => name === "content-type")) {
		output.push({ name: "content-type", value: contentType });
	}
	for (const value of headers.getSetCookie?.() ?? []) {
		output.push({ name: "set-cookie", value });
	}
	return output;
}

function shellFulfillment(
	shell: FetchResult,
): { contentType?: string } | undefined {
	const charset = declaredCharset(shell.contentType, shell.body.slice(0, 4096));
	if (charset)
		return ["utf-8", "utf8", "us-ascii"].includes(charset) ? {} : undefined;
	if (shell.body.includes("�")) return;
	const contentType = shell.contentType.split(";")[0]?.trim() || "text/html";
	return { contentType: `${contentType}; charset=utf-8` };
}
