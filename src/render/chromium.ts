import { errorMessage } from "../core/errors.ts";
import { hashContent } from "../core/hash.ts";
import { artifactUrl } from "../core/identity.ts";
import { awaitWithSignal } from "../core/parallel.ts";
import type {
	Captures,
	FetchResult,
	Settings,
	TextSuccess,
} from "../core/types.ts";
import { failureKind } from "../fetch/result.ts";
import { validatePublicHttpUrl } from "../security/url.ts";
import {
	type BrowserView,
	configure,
	launchChrome,
	openTab,
	type Tab,
} from "./browser.ts";
import { relayRequests, robotsFor, shellResponse } from "./relay.ts";
import {
	type Clock,
	type LoadedDocument,
	type RenderReport,
	type Run,
	startRun,
	systemClock,
} from "./run.ts";
import { reveal, settle } from "./settle.ts";
import { type CaptureRequest, capture, serialize } from "./snapshot.ts";

export type ChromiumRenderMetrics = { renderMs: number } & RenderReport;

export type ChromiumRenderResult =
	| {
			ok: true;
			result: FetchResult;
			captures?: Captures;
			metrics: ChromiumRenderMetrics;
	  }
	| {
			ok: false;
			kind: "timeout" | "render";
			error: string;
			metrics: ChromiumRenderMetrics;
	  };

type RenderOptions = {
	signal?: AbortSignal;
	explicitSeed?: boolean;
	capture?: CaptureRequest;
	// Whole-render limit; the configured timeout by default.
	timeoutMs?: number;
};

// Local Chrome, one render at a time. Nothing a render leaves behind
// reaches the next: cookies, cache, and the storage of every origin it
// touched are cleared first.
export type ChromiumRenderer = {
	// Configures Chrome; the first render does if nothing did before.
	start(): Promise<void>;
	renderPage(
		shell: FetchResult,
		options?: RenderOptions,
	): Promise<ChromiumRenderResult>;
	close(): Promise<void>;
};

type ChromiumOpenResult =
	| { ok: true; renderer: ChromiumRenderer }
	| { ok: false; error: string };

export async function openChromiumRenderer(
	config: Settings,
): Promise<ChromiumOpenResult> {
	let view: BrowserView | undefined;
	try {
		view = await launchChrome();
		const renderer = createChromiumRenderer(view, config);
		await renderer.start();
		return { ok: true, renderer };
	} catch (error) {
		view?.close();
		return { ok: false, error: errorMessage(error) };
	}
}

export function createChromiumRenderer(
	view: BrowserView,
	config: Settings,
	{ clock = systemClock }: { clock?: Clock } = {},
): ChromiumRenderer {
	const tab = openTab(view);
	let current: Run | undefined;
	let closed = false;
	let ready: Promise<void> | undefined;
	// Origins a render touched, whose storage the next render clears.
	const dirtyOrigins = new Set<string>();
	relayRequests(tab, config, () => current);

	const start = () => {
		ready ??= configure(tab, config.userAgent);
		return ready;
	};
	const close = async () => {
		if (closed) return;
		closed = true;
		tab.close();
	};

	async function renderPage(
		shell: FetchResult,
		options: RenderOptions = {},
	): Promise<ChromiumRenderResult> {
		const started = clock.now();
		const metrics = (report: RenderReport): ChromiumRenderMetrics => ({
			renderMs: clock.now() - started,
			...report,
		});
		const refused = (error: string): ChromiumRenderResult => ({
			ok: false,
			kind: "render",
			error,
			metrics: metrics({ truncated: false }),
		});
		if (closed) return refused("Renderer is closed");
		if (current) return refused("Renderer is busy");
		if (!shell.ok || shell.document || !shell.body)
			return refused("Fetched HTML required");
		const startUrl = shell.redirects?.length ? shell.url : shell.finalUrl;
		const unsafe =
			validatePublicHttpUrl(shell.finalUrl) ?? validatePublicHttpUrl(startUrl);
		if (unsafe) return refused(`Unsafe render URL: ${unsafe}`);

		const controller = new AbortController();
		const signals = [
			controller.signal,
			AbortSignal.timeout(options.timeoutMs ?? config.timeoutMs),
		];
		if (options.signal) signals.push(options.signal);
		const run = startRun({
			shell,
			visual: Boolean(options.capture?.screenshot || options.capture?.pdf),
			signal: AbortSignal.any(signals),
			clock,
			maxBytes: config.maxBytes,
			shellResponse: shellResponse(shell),
		});
		current = run;
		try {
			await prepare(run.signal);
			await tab.navigate(startUrl, run.signal);
			const rendered = await readLoadedPage(tab, run, options, config);
			return { ok: true, ...rendered, metrics: metrics(run.report) };
		} catch (error) {
			const timeout = run.signal.aborted;
			return {
				ok: false,
				kind: timeout ? "timeout" : "render",
				error: timeout ? "Chromium render timed out" : errorMessage(error),
				metrics: metrics(run.report),
			};
		} finally {
			controller.abort();
			for (let waits = 0; run.relay.inflight > 0 && waits < 10; waits++)
				await clock.sleep(50);
			for (const origin of run.relay.origins) dirtyOrigins.add(origin);
			for (const url of [shell.finalUrl, startUrl]) {
				const parsed = URL.parse(url);
				if (parsed) dirtyOrigins.add(parsed.origin);
			}
			if (!(await reset())) await close();
			if (current === run) current = undefined;
		}
	}

	async function prepare(signal: AbortSignal) {
		await awaitWithSignal(start(), signal);
		await tab.send("Network.clearBrowserCookies", {}, signal);
		await tab.send("Network.clearBrowserCache", {}, signal);
		for (const origin of dirtyOrigins) {
			await tab.send(
				"Storage.clearDataForOrigin",
				{ origin, storageTypes: "all" },
				signal,
			);
		}
		dirtyOrigins.clear();
	}

	// Leaves the page blank for the next render; false when Chrome no
	// longer answers.
	async function reset() {
		if (closed) return false;
		try {
			await tab.navigate("about:blank", AbortSignal.timeout(2_000));
			return true;
		} catch {
			return false;
		}
	}

	return { start, renderPage, close };
}

// Settles the page Chrome loaded, reveals its lazy content, and reads it,
// with a screenshot or PDF when asked. Throws when the page ends somewhere
// DocSnap may not keep.
async function readLoadedPage(
	tab: Tab,
	run: Run,
	options: RenderOptions,
	config: Settings,
): Promise<{ result: FetchResult; captures?: Captures }> {
	const closedHosts = await settle(tab, run, config.timeoutMs);
	await reveal(tab, run);
	const page = await serialize(tab, run, closedHosts, config.maxBytes);
	if (page?.exceeded) throw new Error(`Rendered page exceeds ${page.exceeded}`);
	if (page && page.bytes > config.maxBytes)
		throw new Error(`Rendered page exceeds ${config.maxBytes} bytes`);
	if (!page?.html) throw new Error("Rendered page was empty");
	const finalUrl = artifactUrl(page.url);
	if (!finalUrl || validatePublicHttpUrl(finalUrl))
		throw new Error("Rendered page ended at an unsafe URL");
	if (!options.explicitSeed) {
		const robots = await robotsFor(run, new URL(finalUrl).origin, config);
		if (!robots?.allowed(finalUrl))
			throw new Error("Rendered page ended at a robots-disallowed URL");
	}
	const result = renderedResult(
		run.shell,
		finalUrl,
		page.html,
		run.relay.document,
	);
	if (!options.capture) return { result };
	return { result, captures: await capture(tab, options.capture, run.signal) };
}

// The shell as Chrome rendered it: its HTML, where it ended, and the
// status of the document Chrome loaded there.
function renderedResult(
	shell: TextSuccess,
	finalUrl: string,
	html: string,
	loaded: LoadedDocument | undefined,
): FetchResult {
	const document =
		loaded && artifactUrl(loaded.url) === finalUrl ? loaded : shell;
	const redirects = [...(shell.redirects ?? [])];
	const from = artifactUrl(shell.finalUrl);
	if (from && from !== finalUrl) {
		redirects.push({ from, to: finalUrl, type: "client" });
	}
	const result = {
		...shell,
		finalUrl,
		body: html,
		sourceHash: hashContent(html),
		status: document.status,
		contentType: document.contentType,
		redirects,
	};
	if (document.status >= 200 && document.status <= 299) return result;
	return {
		...result,
		ok: false,
		error: `HTTP ${document.status}`,
		failureKind: failureKind(document.status),
	};
}
