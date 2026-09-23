import type {
	FetchedUrl,
	PageFailure,
	PageRecord,
	Settings,
} from "../core/types.ts";
import type { ChromiumRenderer, ChromiumRenderResult } from "./chromium.ts";

export const maxConsecutiveRenderMisses = 3;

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

export async function renderChromePage(
	session: ChromeSession,
	input: FetchedUrl,
	settings: Settings,
	capture?: { screenshot?: boolean; pdf?: boolean },
): Promise<ChromiumRenderResult | undefined> {
	const remainingMs = session.budgetMs - session.renderMs;
	if (remainingMs <= 0) {
		session.truncated = true;
		session.stopReason = "budget";
		return;
	}
	if (!(await ensureChrome(session, settings)) || !session.browser) return;
	session.attempted++;
	const timeout = AbortSignal.timeout(
		Math.max(1, Math.min(settings.timeoutMs, Math.ceil(remainingMs))),
	);
	const rendered = await session.browser.renderPage(input.result, {
		explicitSeed: input.wasSeed === true,
		...(capture ? { capture } : {}),
		signal: settings.signal
			? AbortSignal.any([timeout, settings.signal])
			: timeout,
	});
	session.renderMs += rendered.metrics.renderMs;
	session.truncated ||= rendered.metrics.truncated;
	return rendered;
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
