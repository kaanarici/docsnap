import { captureDiscovered } from "./core/capture.ts";
import {
	buildPipelineConfig,
	buildRefreshConfig,
	type ConfigInput,
} from "./core/config.ts";
import { InputError } from "./core/input-error.ts";
import { runPipeline } from "./core/pipeline.ts";
import {
	type DiscoverySource,
	type FailureKind,
	failureCanRetry,
	type PipelineConfig,
	type RunRecord,
	type RunSummary,
	runSucceeded,
} from "./core/types.ts";
import { recoverInterruptedOutput } from "./output/writer.ts";
import { closeChromeSession, createChromeSession } from "./render/session.ts";
import {
	readRefreshSummary,
	summaryFailure,
	summaryOutcome,
} from "./report/summary.ts";

export { type ReadOptions, type ReadResult, readPage } from "./core/read.ts";
export type {
	DiscoverySource,
	FailureKind,
	FragmentSelection,
	PageExtractor,
	PageFailure,
	PageKind,
	PageOutput,
	PageRecord,
	PageSection,
	PageSuccess,
	RefreshSummary,
	RunRecord,
	RunSummary,
	SeedSummary,
} from "./core/types.ts";
export { InputError };

export type CaptureOptions = {
	url: string;
	outDir?: string;
	max?: number;
	concurrency?: number;
	clean?: boolean;
	// Capture only the supplied page. Site discovery is the default for
	// section and site roots; specific page URLs are captured alone.
	page?: boolean;
	preferMarkdown?: boolean;
	site?: boolean;
	include?: string[];
	exclude?: string[];
	userAgent?: string;
	timeoutMs?: number;
	maxBytes?: number;
	render?: boolean;
	signal?: AbortSignal;
};

export type RefreshOptions = {
	outDir: string;
	max?: number;
	concurrency?: number;
	timeoutMs?: number;
	render?: boolean;
	signal?: AbortSignal;
};

export type MapOptions = Omit<
	CaptureOptions,
	"outDir" | "clean" | "page" | "site"
>;

export type ResultError = { code: string; retryable: boolean };

export type PlanRenderSummary = {
	attempted: number;
	rendered: number;
	failed: number;
	skipped: number;
	truncated: boolean;
	stopReason?: "budget" | "no_new_urls";
	unavailable?: string;
	errors?: Array<{ url: string; kind: "timeout" | "render"; error: string }>;
};

export type CaptureResult = {
	ok: boolean;
	message: string;
	next: string;
	warnings: string[];
	outDir: string;
	summary: RunSummary;
	pages: RunRecord[];
	error?: ResultError;
};

export type MapResult = {
	ok: boolean;
	message: string;
	next: string;
	warnings: string[];
	seedUrl: string;
	complete: boolean;
	discoveryTruncated: boolean;
	limit: number;
	maxReached: boolean;
	entries: Array<{ url: string; source: DiscoverySource }>;
	errors: Array<{ url: string; failureKind?: FailureKind; error?: string }>;
	errorsOmitted?: number;
	render?: PlanRenderSummary;
	error?: ResultError;
};

// Captures one page or a site into outDir and returns the run summary, the
// page records, and the same message, next step, and warnings the CLI prints.
export async function capture(options: CaptureOptions): Promise<CaptureResult> {
	const { url, page, signal, ...rest } = options;
	const input: ConfigInput = { seedUrl: url, ...rest };
	if (page !== undefined) input.pageOnly = page;
	return runCapture(buildPipelineConfig(input), signal);
}

// Recaptures an existing corpus from the URL and filters stored in its
// summary.json and reports what changed.
export async function refresh(options: RefreshOptions): Promise<CaptureResult> {
	options.signal?.throwIfAborted();
	let prior: Awaited<ReturnType<typeof readRefreshSummary>>;
	try {
		await recoverInterruptedOutput(options.outDir);
		prior = await readRefreshSummary(options.outDir);
	} catch (error) {
		throw new InputError(
			error instanceof Error ? error.message : String(error),
			"Pass a readable DocSnap corpus directory containing summary.json, or capture it first.",
		);
	}
	const config = buildRefreshConfig(prior, {
		outDir: options.outDir,
		max: options.max,
		concurrency: options.concurrency,
		timeoutMs: options.timeoutMs,
		render: options.render,
	});
	return runCapture(config, options.signal);
}

// Plans a site capture and returns the candidate list without writing files.
// It walks the same traversal as capture, previewing static indexes without
// fetching every listed page.
export async function map(options: MapOptions): Promise<MapResult> {
	const { url, signal, ...rest } = options;
	const config = buildPipelineConfig({ seedUrl: url, ...rest, site: true });
	if (signal) config.signal = signal;
	const chrome = createChromeSession();
	let captured: Awaited<ReturnType<typeof captureDiscovered>>;
	try {
		captured = await captureDiscovered(config, chrome);
	} finally {
		await closeChromeSession(chrome);
	}
	const failures = captured.records.flatMap((record) =>
		record.ok
			? []
			: [
					{
						url: record.url,
						failureKind: record.failureKind,
						error: record.error,
					},
				],
	);
	const errors = failures.slice(0, 3);
	const entries = [
		...captured.records.filter((record) => record.ok),
		...captured.listed,
	].map(({ url, source }) => ({ url, source }));
	const discoveryTruncated =
		captured.discoveryTruncated || !!captured.stopReason || chrome.truncated;
	const limit = captured.captureLimit;
	const maxReached = entries.length >= limit;
	const complete =
		captured.exhausted &&
		!discoveryTruncated &&
		failures.length === 0 &&
		!chrome.failed;
	const warnings = [
		...(failures.length
			? [
					`${failures.length} discovered URL${failures.length === 1 ? " failed" : "s failed"}.`,
				]
			: []),
		...(discoveryTruncated && !maxReached
			? ["Discovery stopped at its safety limit."]
			: []),
	];
	const result: MapResult = {
		ok: entries.length > 0,
		message: entries.length
			? `Found ${entries.length} capture candidate${entries.length === 1 ? "" : "s"}.`
			: (errors[0]?.error ?? "DocSnap found no usable URLs."),
		next: entries.length
			? complete
				? "Capture the site when you are ready."
				: maxReached
					? "Use this map. Increase the page limit only if broader coverage matters."
					: "Use this map for the current task; capture a specific missing page only if it matters."
			: "Check that the URL is public and reachable, then retry.",
		warnings,
		seedUrl: config.seedUrl,
		complete,
		discoveryTruncated,
		limit,
		maxReached,
		entries,
		errors,
	};
	if (failures.length > errors.length)
		result.errorsOmitted = failures.length - errors.length;
	if (chrome.attempted > 0 || chrome.truncated) {
		result.render = {
			attempted: chrome.attempted,
			rendered: chrome.rendered,
			failed: chrome.failed,
			skipped: chrome.skipped,
			truncated: chrome.truncated,
		};
		if (chrome.stopReason)
			result.render.stopReason =
				chrome.stopReason === "budget" ? "budget" : "no_new_urls";
		if (chrome.unavailable) result.render.unavailable = chrome.unavailable;
	}
	if (!result.ok) {
		result.error = {
			code: errors[0]?.failureKind?.toUpperCase() ?? "MAP_FAILED",
			retryable: failureCanRetry(errors[0]?.failureKind),
		};
	}
	return result;
}

async function runCapture(
	config: PipelineConfig,
	signal?: AbortSignal,
): Promise<CaptureResult> {
	const { summary, records } = await runPipeline(config, signal);
	const ok = runSucceeded(summary);
	const result: CaptureResult = {
		ok,
		...summaryOutcome(summary),
		outDir: summary.outDir,
		summary,
		pages: records,
	};
	if (!ok) result.error = summaryFailure(summary);
	return result;
}
