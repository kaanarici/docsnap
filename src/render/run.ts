import { setOf } from "../core/text.ts";
import type { FetchSuccess, HeaderMap } from "../core/types.ts";
import type { Robots } from "../fetch/robots.ts";
import type { BytePool } from "../fetch/transport.ts";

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

// How a render tells time and waits. Tests pass a clock whose waits cost no
// wall-clock time.
export type Clock = { now(): number; sleep(ms: number): Promise<void> };
export const systemClock: Clock = {
	now: () => performance.now(),
	sleep: (ms) => Bun.sleep(ms),
};

// What a render has found so far, and whether a limit cut it short.
export type RenderReport = {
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

// The response Chrome gets for the shell document: the headers of the
// fetch that produced it, and a charset where the text needs one.
export type ShellResponse = { headers: HeaderMap; contentType?: string };

// A document Chrome loaded into the main frame.
export type LoadedDocument = {
	url: string;
	status: number;
	contentType: string;
};

// What the relay has done for one render, counted against its budget.
// Only the relay writes it.
type RelayState = {
	// Requests Chrome paused, those counted against the relay budget, and
	// those not yet answered.
	intercepted: number;
	relayed: number;
	inflight: number;
	// Origins relayed from, their robots.txt, and all their rules together.
	origins: Set<string>;
	robots: Map<string, Promise<Robots | undefined>>;
	robotRules: number;
	// What relayed responses and robots files may still take.
	bytes: BytePool;
	// Requests Chrome announced as scripts: a worker's script pauses as
	// "Other".
	scripts: Set<string>;
	// The main frame, known from its first document request, and the
	// document it last received.
	frameId?: string;
	document?: LoadedDocument;
	// The fetched shell, until Chrome asks for it.
	shell?: ShellResponse;
};

// One render in progress, current until the renderer resets the page. The
// relay keeps its state here, and every stage adds what it found, or what
// limited it, to the report.
export type Run = {
	readonly shell: FetchSuccess;
	readonly budget: RenderBudget;
	// Screenshots and PDFs need the images and fonts a text render skips.
	readonly visual: boolean;
	readonly signal: AbortSignal;
	readonly clock: Clock;
	readonly relay: RelayState;
	readonly report: RenderReport;
};

export function startRun(input: {
	shell: FetchSuccess;
	visual: boolean;
	signal: AbortSignal;
	clock: Clock;
	maxBytes: number;
	shellResponse: ShellResponse | undefined;
}): Run {
	const budget = input.visual ? visualBudget : textBudget;
	const relay: RelayState = {
		intercepted: 0,
		relayed: 0,
		inflight: 0,
		origins: new Set(),
		robots: new Map(),
		robotRules: 0,
		bytes: { remaining: Math.min(input.maxBytes * 2, budget.bytes) },
		scripts: new Set(),
	};
	if (input.shellResponse) relay.shell = input.shellResponse;
	return {
		shell: input.shell,
		budget,
		visual: input.visual,
		signal: input.signal,
		clock: input.clock,
		relay,
		report: { truncated: false },
	};
}
