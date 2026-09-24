import type {
	FetchedUrl,
	PageFailure,
	PageRecord,
	Settings,
} from "../core/types.ts";
import type { ChromiumRenderer, ChromiumRenderResult } from "./chromium.ts";
import type { CaptureRequest } from "./snapshot.ts";

export const maxConsecutiveRenderMisses = 3;
// A screenshot or PDF render loads images and fonts, scrolls the whole page,
// and waits for pixels, so it may take longer than a text render.
const captureRenderMs = 30_000;

export type ChromeStopReason = "budget" | "no_recovery";

// One local Chrome for a read or a crawl, opened on first use. Renders stop
// after the time budget or after repeated renders that recover nothing.
export type ChromeSession = {
	budgetMs: number;
	attempted: number;
	rendered: number;
	recovered: number;
	failed: number;
	renderMs: number;
	skipped: number;
	truncated: boolean;
	stopReason?: ChromeStopReason;
	unavailable?: string;
	misses: number;
	browser?: ChromiumRenderer;
	// The last render asked for. One Chrome renders one page at a time, so
	// each render waits for the one before it.
	turn?: Promise<unknown>;
};

export type ChromeSummary = {
	recovered: number;
	failed: number;
	skipped: number;
	truncated: boolean;
	stopReason?: ChromeStopReason;
	unavailable?: string;
};

export function createChromeSession(budgetMs: number): ChromeSession {
	return {
		budgetMs,
		attempted: 0,
		rendered: 0,
		recovered: 0,
		failed: 0,
		renderMs: 0,
		skipped: 0,
		truncated: false,
		misses: 0,
	};
}

// A crawl may spend five seconds of Chrome per page, up to two minutes.
export function crawlChromeBudgetMs(settings: Settings, pages: number) {
	return Math.min(120_000, Math.max(settings.timeoutMs, pages * 5_000));
}

// A read renders one page, or captures it.
export function readChromeBudgetMs(settings: Settings, capture: boolean) {
	return Math.max(settings.timeoutMs, capture ? captureRenderMs : 10_000);
}

export function chromeStopped(session: ChromeSession) {
	return Boolean(
		session.stopReason ||
			session.unavailable ||
			session.misses >= maxConsecutiveRenderMisses,
	);
}

export function skipChrome(
	session: ChromeSession,
	count: number,
	reason?: ChromeStopReason,
) {
	session.skipped += count;
	if (!reason) return;
	session.truncated = true;
	session.stopReason = reason;
}

export function needsChrome(record: PageRecord): record is PageFailure {
	return !record.ok && record.failureKind === "app_shell";
}

export async function closeChromeSession(session: ChromeSession) {
	const browser = session.browser;
	delete session.browser;
	await browser?.close();
}

// Renders when the session's earlier renders are done: a crawl reads many
// pages at once, and a render refused as busy would count as a miss.
export function renderChromePage(
	session: ChromeSession,
	input: FetchedUrl,
	settings: Settings,
	capture?: CaptureRequest,
): Promise<ChromiumRenderResult | undefined> {
	const rendered = (session.turn ?? Promise.resolve()).then(() =>
		renderNow(session, input, settings, capture),
	);
	session.turn = rendered.catch(() => undefined);
	return rendered;
}

// Renders the page, or skips it once Chrome has stopped, is unavailable, or
// is out of time; a skip is counted.
async function renderNow(
	session: ChromeSession,
	input: FetchedUrl,
	settings: Settings,
	capture?: CaptureRequest,
): Promise<ChromiumRenderResult | undefined> {
	if (chromeStopped(session)) {
		skipChrome(
			session,
			1,
			session.unavailable ? undefined : (session.stopReason ?? "no_recovery"),
		);
		return;
	}
	const remainingMs = session.budgetMs - session.renderMs;
	if (remainingMs <= 0) {
		skipChrome(session, 1, "budget");
		return;
	}
	if (!(await ensureChrome(session, settings)) || !session.browser) {
		skipChrome(session, 1);
		return;
	}
	session.attempted++;
	const limitMs = capture
		? Math.max(settings.timeoutMs, captureRenderMs)
		: settings.timeoutMs;
	const rendered = await session.browser.renderPage(input.result, {
		explicitSeed: input.wasSeed === true,
		...(capture ? { capture } : {}),
		timeoutMs: Math.max(1, Math.min(limitMs, Math.ceil(remainingMs))),
		...(settings.signal ? { signal: settings.signal } : {}),
	});
	session.renderMs += rendered.metrics.renderMs;
	session.truncated ||= rendered.metrics.truncated;
	if (rendered.ok) session.rendered++;
	else {
		session.failed++;
		session.misses++;
	}
	return rendered;
}

// Whether a render gave its page something to read. Renders that recover
// nothing, one after another, stop Chrome for the rest of the run.
export function renderRecovered(session: ChromeSession, recovered: boolean) {
	if (recovered) {
		session.recovered++;
		session.misses = 0;
	} else session.misses++;
}

export function chromeSummary(
	session: ChromeSession,
): ChromeSummary | undefined {
	if (session.attempted === 0) return;
	const summary: ChromeSummary = {
		recovered: session.recovered,
		failed: session.failed,
		skipped: session.skipped,
		truncated: session.truncated,
	};
	if (session.stopReason) summary.stopReason = session.stopReason;
	if (session.unavailable) summary.unavailable = session.unavailable;
	return summary;
}

async function ensureChrome(session: ChromeSession, settings: Settings) {
	if (session.unavailable || session.stopReason) return false;
	if (session.browser) return true;
	const { openChromiumRenderer } = await import("./chromium.ts");
	const opened = await openChromiumRenderer(settings);
	if (!opened.ok) {
		session.attempted++;
		session.failed++;
		session.unavailable = opened.error;
		return false;
	}
	session.browser = opened.renderer;
	return true;
}
