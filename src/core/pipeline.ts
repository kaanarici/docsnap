import { dirname, resolve } from "node:path";
import { seedInputUrl } from "../discover/index.ts";
import { loadedRobots } from "../discover/robots.ts";
import { sectionsOf } from "../extract/headings.ts";
import { runFiles } from "../output/files.ts";
import { rewriteLocalLinks } from "../output/links.ts";
import { renderPage } from "../output/page.ts";
import { assignOutputPaths, pathMap } from "../output/paths.ts";
import { loadPrior, type PriorState } from "../output/prior.ts";
import { corpusLimits } from "../output/read.ts";
import { recoverOutput } from "../output/transaction.ts";
import {
	acquireOutputLock,
	assertOutputRootSafe,
	commitStagedOutput,
	discardStagedOutput,
	outputDirHasContent,
	prepareOutput,
	stagePages,
	stageStalePages,
} from "../output/writer.ts";
import {
	type ChromeSession,
	chromeRunSummary,
	closeChromeSession,
	createChromeSession,
} from "../render/session.ts";
import { buildSummary } from "../report/summary.ts";
import { type CaptureOutcome, captureDiscovered } from "./capture.ts";
import { releaseDirLock } from "./dir-lock.ts";
import {
	assertTrustedMutationPath,
	resolveSafeRelativePath,
} from "./fs-safety.ts";
import { hashContent } from "./hash.ts";
import { InputError } from "./input-error.ts";
import type {
	PageOutput,
	PageRecord,
	PageSuccess,
	PathedPage,
	PipelineConfig,
	PipelineResult,
} from "./types.ts";

export async function runPipeline(
	config: PipelineConfig,
	signal?: AbortSignal,
): Promise<PipelineResult> {
	signal?.throwIfAborted();
	assertOutputRootSafe(config);
	await assertTrustedMutationPath(
		dirname(resolve(config.outDir)),
		`Refusing externally writable output path: ${config.outDir}`,
	);
	signal?.throwIfAborted();
	const lock = await acquireOutputLock(config);
	const render = createChromeSession();
	const runConfig = signal ? { ...config, signal } : config;
	try {
		await recoverOutput(config.outDir);
		await prepareOutput(config);
		return await runPipelineLocked(runConfig, render, signal);
	} finally {
		try {
			await closeChromeSession(render);
		} finally {
			await releaseDirLock(lock);
		}
	}
}
async function runPipelineLocked(
	config: PipelineConfig,
	render: ChromeSession,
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
	const captured = await captureDiscovered(config, render, prior);
	let pageRecords = captured.records;
	const successfulPages = selectWithinCap(pageRecords, captured.captureLimit);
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
		const materialized = materializeOutputs(linkedPages, prior);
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
	if (prior.enabled && prior.records.length > 0 && renderedPages.length === 0) {
		throw new Error(
			"Refresh captured no pages; existing corpus left unchanged.",
		);
	}
	assertCompleteRefresh(prior, config, pageRecords, renderedPages, captured);
	signal?.throwIfAborted();
	const staged = await stagePages(renderedPages, config, prior);
	try {
		signal?.throwIfAborted();
		await stageStalePages(staged, prior, config);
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
		const robots = await loadedRobots(seedOrigin, config);
		const renderSummary = chromeRunSummary(render);
		const summaryConfig =
			captured.captureLimit === config.max
				? config
				: { ...config, max: captured.captureLimit };
		const summary = buildSummary(pageRecords, staged.outputs, summaryConfig, {
			refresh: staged.refresh,
			discoveryTruncated:
				captured.discoveryTruncated || captured.stopReason !== undefined,
			...(captured.seedResource ? { seedResource: captured.seedResource } : {}),
			...(renderSummary ? { render: renderSummary } : {}),
			...(captured.stopReason ? { stopReason: captured.stopReason } : {}),
			...(captured.retryAt ? { retryAt: captured.retryAt } : {}),
			...(robots?.unavailable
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

function assertCompleteRefresh(
	prior: PriorState,
	config: PipelineConfig,
	records: PageRecord[],
	outputs: PageOutput[],
	captured: CaptureOutcome,
) {
	if (!prior.enabled || prior.records.length === 0) return;
	const intentionalDownsize =
		config.maxExplicit &&
		config.max < prior.records.length &&
		outputs.length === config.max;
	if (intentionalDownsize) return;
	const retained = new Set(outputs.map((page) => page.outputPath));
	const missing = prior.records.filter(
		(page) => !retained.has(page.outputPath),
	);
	if (missing.length === 0) return;
	const confirmedGone = new Set(
		records
			.filter((record) => !record.ok && record.failureKind === "not_found")
			.map((record) => prior.find(record)?.outputPath)
			.filter((path): path is string => Boolean(path)),
	);
	const unconfirmed = missing.some(
		(page) => !confirmedGone.has(page.outputPath),
	);
	const incomplete =
		captured.discoveryTruncated ||
		captured.stopReason !== undefined ||
		records.some((record) => !record.ok && record.failureKind !== "not_found");
	if (unconfirmed && incomplete) {
		throw new Error("Refresh was incomplete; existing corpus left unchanged.");
	}
}

function selectWithinCap(records: PageRecord[], limit: number) {
	const selected: PageSuccess[] = [];
	for (const record of records) {
		if (record.ok && selected.length < limit) selected.push(record);
	}
	return selected;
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
		if (!outputPath || !resolveSafeRelativePath(config.outDir, outputPath))
			continue;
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

function materializeOutputs(
	records: PathedPage[],
	prior: PriorState,
): PageOutput[] {
	return records.map((record) => {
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
	});
}
