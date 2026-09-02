import { pruneCache } from "../cache/eviction.ts";
import { resourceAllowed } from "../discover/corpus.ts";
import type { PageResources } from "../discover/nav.ts";
import { type CapturePlan, planCapture } from "../discover/plan.ts";
import { loadRobots } from "../discover/robots.ts";
import { seedInputUrl } from "../discover/seed.ts";
import { normalizeUrl, pathAllowed } from "../discover/url.ts";
import { sectionsOf } from "../extract/headings.ts";
import { createExtractionPool, type ExtractionPool } from "../extract/pool.ts";
import { isLowQuality } from "../extract/quality.ts";
import { fetchMany } from "../fetch/candidate.ts";
import { fetchText, preferredMarkdownAccept } from "../fetch/fetcher.ts";
import { failed, filteredNonPageResult } from "../fetch/result.ts";
import { runFiles } from "../output/files.ts";
import { rewriteLocalLinks } from "../output/links.ts";
import { renderPage } from "../output/page.ts";
import { assignOutputPaths, pathMap } from "../output/paths.ts";
import {
	conditionalRequestForPrior,
	loadPrior,
	type PriorState,
	recoverPriorPage,
	resolvePriorOutputPath,
} from "../output/prior.ts";
import { corpusLimits } from "../output/read.ts";
import {
	acquireOutputLock,
	assertOutputRootSafe,
	commitStagedOutput,
	discardStagedOutput,
	outputDirHasContent,
	prepareOutput,
	releaseOutputLock,
	stagePages,
	stageStalePages,
} from "../output/writer.ts";
import {
	type ChromeSession,
	chromeBudgetMs,
	chromeRunSummary,
	chromeStopped,
	closeChromeSession,
	createChromeSession,
	maxConsecutiveRenderMisses,
	needsChrome,
	renderChromePage,
	skipChrome,
} from "../render/session.ts";
import { buildSummary } from "../report/summary.ts";
import { maxGeneratedCapturePages } from "./config.ts";
import { dedupeRecords } from "./dedupe.ts";
import { hashContent } from "./hash.ts";
import { InputError } from "./input-error.ts";
import { runBounded } from "./parallel.ts";
import { refreshSummary } from "./refresh.ts";
import type {
	DiscoveredUrl,
	FetchedUrl,
	PageOutput,
	PageRecord,
	PageSuccess,
	PathedPage,
	PipelineConfig,
	PipelineResult,
} from "./types.ts";

type PriorRecoveryUpdates = Parameters<typeof recoverPriorPage>[2];
export async function runPipeline(
	config: PipelineConfig,
	signal?: AbortSignal,
): Promise<PipelineResult> {
	signal?.throwIfAborted();
	assertOutputRootSafe(config);
	await prepareOutput(config);
	signal?.throwIfAborted();
	const lock = await acquireOutputLock(config);
	const render = createChromeSession();
	const extraction = createExtractionPool();
	const runConfig = signal ? { ...config, signal } : config;
	try {
		return await runPipelineLocked(runConfig, render, extraction, signal);
	} finally {
		try {
			await extraction.close();
		} finally {
			try {
				await closeChromeSession(render);
			} finally {
				await releaseOutputLock(lock);
			}
		}
	}
}
async function runPipelineLocked(
	config: PipelineConfig,
	render: ChromeSession,
	extraction: ExtractionPool,
	signal?: AbortSignal,
): Promise<PipelineResult> {
	signal?.throwIfAborted();
	const prior = await loadPrior(config);
	if (prior.reason === "seed_mismatch") {
		throw new InputError(
			`Output directory contains a corpus for ${prior.seedUrl}, not ${config.seedUrl}.`,
			"Choose a different --out directory, or use --clean to replace this corpus.",
		);
	}
	if (prior.reason === "invalid_manifest") {
		throw new Error(
			`Invalid ${runFiles.manifest} in ${config.outDir}; rerun with --clean or choose a different -o so stale Markdown cannot mix with the new corpus.`,
		);
	}
	if (
		prior.reason === "missing_manifest" &&
		!config.clean &&
		(await outputDirHasContent(config.outDir))
	) {
		throw new Error(
			`Existing output directory has no valid ${runFiles.manifest}: ${config.outDir}. Use --clean or choose a different -o so stale Markdown cannot mix with the new corpus.`,
		);
	}
	const pageConditional = config.pageOnly
		? conditionalRequestForPrior(prior, { url: config.seedUrl })
		: undefined;
	const plan = await planCapture(config, {
		...(pageConditional ? { pageConditional } : {}),
		conditionalFor: (item) => conditionalRequestForPrior(prior, item),
		priorLinks: (item) => prior.find(item)?.links,
		chrome: render,
	});
	signal?.throwIfAborted();
	const captured = await capturePlanned(
		plan,
		config,
		prior,
		render,
		extraction,
		signal,
	);
	let pageRecords = captured.records;
	const successfulPages = selectWithinCap(pageRecords, config);
	let outputPaths = preservePriorOutputPaths(
		assignOutputPaths(successfulPages),
		prior,
		config,
	);
	let outputSources = successfulPages;
	let renderedPages: PageOutput[];
	const priorUrls = new Map(
		prior.records.map((record) => [record.outputPath, record.finalUrl]),
	);
	for (;;) {
		const localPaths = pathMap(outputPaths);
		const linkedPages = outputPaths.map((record) =>
			rewriteLocalLinks(record, localPaths, priorUrls),
		);
		const materialized = await materializeOutputs(linkedPages, prior, config);
		const limited = partitionPageOutputs(
			pageRecords,
			outputSources,
			materialized,
		);
		pageRecords = limited.records;
		renderedPages = limited.outputs;
		if (limited.rejectedIndexes.length === 0) break;
		const rejected = new Set(limited.rejectedIndexes);
		outputPaths = outputPaths.filter((_, index) => !rejected.has(index));
		outputSources = limited.candidates;
	}
	const refreshReport = await refreshSummary(prior, renderedPages, config);
	if (prior.enabled && prior.records.length > 0 && renderedPages.length === 0) {
		throw new Error(
			"Refresh captured no pages; existing corpus left unchanged.",
		);
	}
	signal?.throwIfAborted();
	const staged = await stagePages(renderedPages, config);
	try {
		signal?.throwIfAborted();
		await stageStalePages(staged, prior, config);
		await pruneCache(config);
		const rendered = new Map(
			outputSources.map(
				(source, index) => [source, staged.outputs[index]!] as const,
			),
		);
		const runRecords = pageRecords.flatMap((record) => {
			const output = record.ok ? rendered.get(record) : record;
			return output ? [output] : [];
		});
		const seedOrigin = new URL(seedInputUrl(config.seedUrl)).origin;
		const robots = await loadRobots(seedOrigin, config);
		const renderSummary = chromeRunSummary(render);
		const summary = buildSummary(pageRecords, staged.outputs, config, {
			refresh: refreshReport,
			discoveryTruncated: plan.truncated || captured.stopReason !== undefined,
			...(plan.seedResource ? { seedResource: plan.seedResource } : {}),
			...(renderSummary ? { render: renderSummary } : {}),
			...(captured.stopReason ? { stopReason: captured.stopReason } : {}),
			...(captured.retryAt ? { retryAt: captured.retryAt } : {}),
			...(robots.unavailable
				? { robots: { origin: seedOrigin, unavailable: robots.unavailable } }
				: {}),
		});
		signal?.throwIfAborted();
		await commitStagedOutput(staged, runRecords, summary, config);
		return { records: runRecords, summary };
	} finally {
		await discardStagedOutput(staged);
	}
}

type CaptureOutcome = {
	records: PageRecord[];
	stopReason?: "rate_limited";
	retryAt?: string;
};

// Walks the sorted plan in order and stops once the page cap is met, so the
// same plan always yields the same corpus.
async function capturePlanned(
	plan: CapturePlan,
	config: PipelineConfig,
	prior: PriorState,
	render: ChromeSession,
	extraction: ExtractionPool,
	signal?: AbortSignal,
): Promise<CaptureOutcome> {
	const allowUrl = (url: string) => resourceAllowed(url, config);
	const conditionalFor = (item: DiscoveredUrl) =>
		conditionalRequestForPrior(prior, item);
	const order = new Map<PageRecord, number>();
	const outcome: CaptureOutcome = { records: [] };
	let records: PageRecord[] = [];
	let cursor = 0;
	while (cursor < plan.candidates.length && !capReached(records, config)) {
		signal?.throwIfAborted();
		const batch = plan.candidates.slice(cursor, cursor + config.concurrency);
		cursor += batch.length;
		const fetched = await fetchMany(batch, config, conditionalFor, allowUrl);
		const extracted = await extractFetched(
			fetched,
			config,
			prior,
			render,
			extraction,
		);
		for (const [index, record] of extracted.entries()) {
			order.set(record, batch[index]!.order);
			delete batch[index]!.fetched;
		}
		records = dedupeRecords([...records, ...extracted]);
		if (
			fetched.length > 0 &&
			fetched.every((page) => !page.result.ok && page.result.status === 429)
		) {
			outcome.stopReason = "rate_limited";
			const retryAt = latestRetryAt(fetched);
			if (retryAt) outcome.retryAt = retryAt;
			break;
		}
	}
	const rank = (record: PageRecord) =>
		order.get(record) ?? Number.MAX_SAFE_INTEGER;
	outcome.records = records.sort((a, b) => rank(a) - rank(b));
	return outcome;
}

function countsTowardCap(record: PageRecord, config: PipelineConfig) {
	return config.maxExplicit || record.source !== "llms";
}

function capReached(records: PageRecord[], config: PipelineConfig) {
	let captured = 0;
	for (const record of records) {
		if (record.ok && countsTowardCap(record, config)) captured++;
	}
	return captured >= config.max;
}

function selectWithinCap(records: PageRecord[], config: PipelineConfig) {
	const selected: PageSuccess[] = [];
	let capped = 0;
	for (const record of records) {
		if (!record.ok || selected.length >= maxGeneratedCapturePages) continue;
		if (countsTowardCap(record, config)) {
			if (capped >= config.max) continue;
			capped++;
		}
		selected.push(record);
	}
	return selected;
}

function latestRetryAt(pages: FetchedUrl[]) {
	let latest: { value: string; time: number } | undefined;
	for (const page of pages) {
		if (page.result.ok || !page.result.retryAt) continue;
		const time = Date.parse(page.result.retryAt);
		if (Number.isFinite(time) && (!latest || time > latest.time)) {
			latest = { value: page.result.retryAt, time };
		}
	}
	return latest?.value;
}

export function partitionPageOutputs(
	records: PageRecord[],
	candidates: PageSuccess[],
	outputs: PageOutput[],
) {
	if (candidates.length !== outputs.length) {
		throw new Error(
			"Page output materialization did not preserve record order",
		);
	}
	const failures = new Map<PageSuccess, PageRecord>();
	const acceptedCandidates: PageSuccess[] = [];
	const acceptedOutputs: PageOutput[] = [];
	const rejectedIndexes: number[] = [];
	for (const [index, candidate] of candidates.entries()) {
		const output = outputs[index]!;
		const bytes = Buffer.byteLength(output.rendered);
		if (bytes <= corpusLimits.pageBytes) {
			acceptedCandidates.push(candidate);
			acceptedOutputs.push(output);
			continue;
		}
		rejectedIndexes.push(index);
		failures.set(candidate, {
			...candidate,
			ok: false,
			markdown: "",
			links: [],
			contentHash: "",
			extractor: "none",
			qualityReasons: [],
			error: `Rendered page exceeds corpus page limit (${Math.ceil(corpusLimits.pageBytes / 1024 / 1024)}MB)`,
			failureKind: "too_large",
		});
	}
	return {
		records: records.map((record) =>
			record.ok ? (failures.get(record) ?? record) : record,
		),
		candidates: acceptedCandidates,
		outputs: acceptedOutputs,
		rejectedIndexes,
	};
}

// Returns one record per input, in input order.
async function extractFetched(
	fetched: FetchedUrl[],
	config: PipelineConfig,
	prior: PriorState,
	render: ChromeSession,
	extraction: ExtractionPool,
): Promise<PageRecord[]> {
	const allowUrl = (url: string) => resourceAllowed(url, config);
	const records: PageRecord[] = Array.from({ length: fetched.length });
	const pending: Array<{ index: number; input: FetchedUrl }> = [];
	for (const [index, page] of fetched.entries()) {
		const recovered = await recoverNotModified(page, config, prior, allowUrl);
		if (recovered) records[index] = recovered;
		else pending.push({ index, input: rejectFilteredFinal(page, config) });
	}
	const inputs = pending.map((item) => item.input);
	const extracted = await extraction.extractMany(inputs);
	const extractedRecords = extracted.map(([record, resources]) => {
		mergeResources(record, resources);
		return record;
	});
	const shells = extracted.map(([, , shell]) => shell);
	const renderedRecords = await renderAppShells(
		inputs,
		extractedRecords,
		shells,
		config,
		render,
		extraction,
	);
	for (const [position, item] of pending.entries()) {
		records[item.index] = renderedRecords[position]!;
	}
	return records;
}

async function renderAppShells(
	inputs: FetchedUrl[],
	records: PageRecord[],
	shells: boolean[],
	config: PipelineConfig,
	session: ChromeSession,
	extraction: ExtractionPool,
): Promise<PageRecord[]> {
	const indexes = inputs.flatMap((input, index) => {
		const record = records[index];
		return record &&
			input.result.ok &&
			!input.result.notModified &&
			needsChrome(record, shells[index] === true)
			? [index]
			: [];
	});
	// Chrome is the last resort and only runs when the user asked for it.
	if (indexes.length === 0 || !config.render) return records;
	if (chromeStopped(session)) {
		skipChrome(session, indexes.length);
		return records;
	}
	const budget = chromeBudgetMs(config);
	const output = [...records];
	for (const [offset, index] of indexes.entries()) {
		if (session.misses >= maxConsecutiveRenderMisses) {
			skipChrome(session, indexes.length - offset, "no_recovery");
			break;
		}
		const remaining = budget - session.renderMs;
		if (remaining <= 0) {
			skipChrome(session, indexes.length - offset, "budget");
			break;
		}
		const input = inputs[index]!;
		const original = output[index]!;
		const rendered = await renderChromePage(
			session,
			input,
			config,
			original.ok ? Math.min(remaining, 4_000) : remaining,
		);
		if (!rendered) {
			skipChrome(session, indexes.length - offset);
			break;
		}
		if (!rendered.ok) {
			session.failed++;
			session.misses++;
			if (!original.ok) {
				original.error = `client render: ${rendered.error.slice(0, 300)}`;
				if (rendered.kind === "timeout") original.failureKind = "timeout";
			}
			continue;
		}
		session.rendered++;
		const page = rejectFilteredFinal(
			{ ...input, result: rendered.result },
			config,
		);
		const [extracted] = await extraction.extractMany([page]);
		if (!extracted) {
			session.misses++;
			continue;
		}
		const [record, resources] = extracted;
		if (!record.ok) {
			session.misses++;
			if (!page.result.ok) output[index] = record;
			continue;
		}
		if (
			original.ok &&
			isLowQuality(record.qualityReasons) &&
			(!isLowQuality(original.qualityReasons) ||
				record.qualityReasons.length >= original.qualityReasons.length)
		) {
			session.misses++;
			continue;
		}
		session.recovered++;
		session.misses = 0;
		record.byteSource = "chrome";
		mergeResources(record, { links: resources.links });
		delete record.etag;
		delete record.lastModified;
		output[index] = record;
	}
	return output;
}

function mergeResources(record: PageRecord, page?: PageResources) {
	if (!page) return;
	if (record.ok && page.links.length) {
		record.links = [...new Set([...record.links, ...page.links])].slice(
			0,
			maxGeneratedCapturePages,
		);
	}
}
async function recoverNotModified(
	item: FetchedUrl,
	config: PipelineConfig,
	prior: PriorState,
	allowUrl: ((url: string) => Promise<boolean>) | undefined,
): Promise<PageRecord | undefined> {
	const result = item.result;
	if (!result.ok || !result.notModified) return undefined;
	const previous = prior.find({
		url: result.url,
		finalUrl: result.finalUrl,
	});
	const updates: PriorRecoveryUpdates = {};
	if (result.etag) updates.etag = result.etag;
	if (result.lastModified) updates.lastModified = result.lastModified;
	if (result.fetchedAt) updates.fetchedAt = result.fetchedAt;
	const recovered =
		previous && (config.pageOnly || Array.isArray(previous.links))
			? await recoverPriorPage(config, previous, updates)
			: undefined;
	if (recovered) {
		const updated: PageSuccess = { ...recovered, source: item.source };
		if (item.wasSeed) updated.wasSeed = true;
		return updated;
	}
	item.result = await fetchText(
		result.url,
		config,
		preferredMarkdownAccept,
		undefined,
		allowUrl,
	);
	return undefined;
}
function preservePriorOutputPaths(
	records: PathedPage[],
	prior: PriorState,
	config: PipelineConfig,
): PathedPage[] {
	if (!prior.enabled) return records;
	const assignedOwners = new Map(
		records.map((record) => [record.outputPath, record]),
	);
	const priorPaths = new Map<PathedPage, string>();
	const priorCounts = new Map<string, number>();
	for (const record of records) {
		const outputPath = prior.find(record)?.outputPath;
		if (!outputPath || !resolvePriorOutputPath(config, outputPath)) continue;
		priorPaths.set(record, outputPath);
		priorCounts.set(outputPath, (priorCounts.get(outputPath) ?? 0) + 1);
	}
	return records.map((record) => {
		const outputPath = priorPaths.get(record);
		if (!outputPath || priorCounts.get(outputPath) !== 1) return record;
		const assignedOwner = assignedOwners.get(outputPath);
		if (assignedOwner && assignedOwner !== record) return record;
		return outputPath === record.outputPath
			? record
			: { ...record, outputPath };
	});
}

async function materializeOutputs(
	records: PathedPage[],
	prior: PriorState,
	config: PipelineConfig,
): Promise<PageOutput[]> {
	return runBounded(
		records,
		{
			concurrency: config.concurrency,
			perOrigin: config.concurrency,
			key: () => "output",
		},
		async (record) => {
			// A page whose source and extracted content match the prior run keeps
			// its original capture time, so unchanged pages render identically.
			const previous = prior.enabled ? prior.find(record) : undefined;
			const unchanged =
				previous?.fetchedAt !== undefined &&
				previous.outputPath === record.outputPath &&
				previous.contentHash === record.contentHash &&
				previous.sourceHash === record.sourceHash;
			const dated = unchanged
				? { ...record, fetchedAt: previous.fetchedAt! }
				: record;
			// outputHash covers the Markdown body as written, after link
			// rewriting and without the frontmatter, so capture time never
			// changes it.
			return {
				...dated,
				rendered: renderPage(dated),
				outputHash: hashContent(dated.markdown),
				sections: sectionsOf(dated.markdown),
			};
		},
	);
}

export function rejectFilteredFinal(
	input: FetchedUrl,
	config: PipelineConfig,
): FetchedUrl {
	const { result } = input;
	if (!result.ok) return input;
	if (!input.wasSeed && !pathAllowed(result.finalUrl, config)) {
		return {
			...input,
			result: failed(
				result.url,
				result.finalUrl,
				result.status,
				"redirected to a path excluded by capture filters",
				"blocked",
				result.redirects,
			),
		};
	}
	if (normalizeUrl(result.finalUrl)) return input;
	return {
		...input,
		result: filteredNonPageResult(result, true),
	};
}
