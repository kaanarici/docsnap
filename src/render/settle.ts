import { parseWith } from "../core/json.ts";
import type { Tab } from "./browser.ts";
import {
	autoScrollExpression,
	autoScrollSchema,
	shellStateExpression,
	shellStateSchema,
	visualReadyExpression,
	visualReadySchema,
} from "./page.ts";
import type { Run } from "./run.ts";

// How long to wait for readable content before giving up on it. A text
// render waits out requests still in flight first; a capture does not.
const settleMs = 4_000;
// Readable content has settled once unchanged for stableMs, with the
// network quiet or, failing that, readable for busyMs.
const stableMs = 750;
const busyMs = 3_000;
// Same-origin frames still loading hold the page back this long at most.
const pendingFramesMs = 1_000;
const settlePollMs = 50;
// The network counts as quiet after this long with nothing in flight.
const quietWindowMs = 200;
const quietPollMs = 25;
// Fonts and image decoding before a capture.
const visualReadyMs = 2_000;

// A page whose state cannot be read counts as still loading.
const stillLoading = {
	ready: false,
	textLength: 0,
	meaningful: 0,
	loading: true,
	fingerprint: 0,
	pendingFrames: 0,
	closedHosts: 0,
};

// Waits for the page to show readable content that has stopped changing.
// Returns how many custom elements had no open shadow root at the last
// check: the hosts a closed root could hide behind.
export async function settle(tab: Tab, run: Run, timeoutMs: number) {
	const { clock, relay, report, signal } = run;
	const started = clock.now();
	const budget = Math.min(settleMs, timeoutMs);
	let stableSince = started;
	let fingerprint = -1;
	let readySince: number | undefined;
	while (!signal.aborted) {
		const state =
			parseWith(
				shellStateSchema,
				await tab.evaluate(shellStateExpression, signal),
			) ?? stillLoading;
		const now = clock.now();
		if (state.fingerprint !== fingerprint) {
			fingerprint = state.fingerprint;
			stableSince = now;
		}
		const substantive =
			state.textLength >= 80 &&
			(state.meaningful > 0 || state.textLength >= 500);
		const captureReady =
			state.ready &&
			!state.loading &&
			substantive &&
			(state.pendingFrames === 0 || now - started >= pendingFramesMs);
		readySince = captureReady ? (readySince ?? now) : undefined;
		if (
			readySince !== undefined &&
			now - stableSince >= stableMs &&
			(relay.inflight === 0 || now - readySince >= busyMs)
		) {
			if (relay.inflight > 0 || state.pendingFrames > 0)
				report.truncated = true;
			return state.closedHosts;
		}
		if (now - started >= budget && (relay.inflight === 0 || run.visual)) {
			report.truncated = true;
			// Readable text, or pixels the caller asked for, beat waiting on.
			if (substantive || run.visual) return state.closedHosts;
			throw new Error("Rendered page remained an app shell");
		}
		await clock.sleep(settlePollMs);
	}
	throw signal.reason;
}

// Scrolls through the page so lazy images and load-on-scroll content
// arrive, then lets the requests that started finish. Before a screenshot
// or PDF it also waits for fonts and decoded images and skips finite
// animations to their end. A page that navigates away meanwhile is read
// as it now stands.
export async function reveal(tab: Tab, run: Run) {
	const { budget, report, signal } = run;
	try {
		const scroll = parseWith(
			autoScrollSchema,
			await tab.evaluate(autoScrollExpression(budget.scrollMs), signal),
		);
		if (scroll) report.scroll = scroll;
		await networkQuiet(run, budget.quietMs);
		if (!run.visual) return;
		const images = parseWith(
			visualReadySchema,
			await tab.evaluate(visualReadyExpression(visualReadyMs), signal),
		);
		if (images) report.images = images;
	} catch (error) {
		if (signal.aborted) throw error;
	}
}

// Waits up to budgetMs for the relay to go quiet; requests still in flight
// after that cut the render short.
async function networkQuiet(run: Run, budgetMs: number) {
	const { clock, relay, signal } = run;
	const started = clock.now();
	let quietSince = started;
	for (let now = started; now - started < budgetMs; ) {
		signal.throwIfAborted();
		if (relay.inflight > 0) quietSince = now;
		else if (now - quietSince >= quietWindowMs) return;
		await clock.sleep(quietPollMs);
		now = clock.now();
	}
	if (relay.inflight > 0) run.report.truncated = true;
}
