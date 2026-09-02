import { pruneCache } from "./cache/eviction.ts";
import {
	buildPipelineConfig,
	buildRefreshConfig,
	type ConfigInput,
	defaultOutDir,
	parseUrl,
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
import { discoverMap } from "./discover/map-run.ts";
import type { PlanRenderSummary } from "./discover/plan.ts";
import {
	readRefreshSummary,
	summaryFailure,
	summaryOutcome,
} from "./report/summary.ts";

export { defaultConcurrency } from "./core/config.ts";
export type {
	DiscoverySource,
	FailureKind,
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
export type { PlanRenderSummary } from "./discover/plan.ts";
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
	site?: boolean;
	cache?: boolean;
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
	cache?: boolean;
	signal?: AbortSignal;
};

export type MapOptions = Omit<
	CaptureOptions,
	"outDir" | "clean" | "page" | "site"
>;

export type ResultError = { code: string; retryable: boolean };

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
		cache: options.cache ?? true,
	});
	return runCapture(config, options.signal);
}

// Plans a site capture and returns the candidate list without writing files.
export async function map(options: MapOptions): Promise<MapResult> {
	const { url, signal, ...rest } = options;
	const built = buildPipelineConfig({
		seedUrl: url,
		...rest,
		maxExplicit: true,
		site: true,
	});
	const config = signal ? { ...built, signal } : built;
	let discovery: Awaited<ReturnType<typeof discoverMap>>;
	try {
		discovery = await discoverMap(config);
	} finally {
		await pruneCache(config);
	}
	const failures = discovery.urls.flatMap((entry) =>
		entry.fetched && !entry.fetched.ok
			? [
					{
						url: entry.url,
						failureKind: entry.fetched.failureKind,
						error: entry.fetched.error,
					},
				]
			: [],
	);
	const errors = failures.slice(0, 3);
	const entries = discovery.urls
		.filter((entry) => !entry.fetched || entry.fetched.ok)
		.map(({ url, source }) => ({ url, source }));
	const discoveryTruncated = discovery.truncated ?? false;
	const maxReached = entries.length >= config.max;
	const complete = discovery.complete ?? false;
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
		limit: config.max,
		maxReached,
		entries,
		errors,
	};
	if (failures.length > errors.length) {
		result.errorsOmitted = failures.length - errors.length;
	}
	if (discovery.render) result.render = discovery.render;
	if (!result.ok) {
		result.error = {
			code: errors[0]?.failureKind?.toUpperCase() ?? "MAP_FAILED",
			retryable: failureCanRetry(errors[0]?.failureKind),
		};
	}
	return result;
}

// The directory a capture of url writes to when outDir is not given.
export function defaultOutputDir(url: string): string {
	try {
		return defaultOutDir(parseUrl(url).href);
	} catch {
		throw new InputError(`Invalid URL: ${url}`);
	}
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
