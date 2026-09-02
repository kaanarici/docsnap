import { basename, join, resolve } from "node:path";
import { InputError } from "../core/input-error.ts";
import { runBounded } from "../core/parallel.ts";
import type { RunSummary } from "../core/types.ts";
import {
	type CaptureOptions,
	type CaptureResult,
	capture,
	defaultConcurrency,
	defaultOutputDir,
	type RefreshOptions,
	refresh,
} from "../index.ts";
import { runFiles } from "../output/files.ts";
import { failureResult, successResult, writeResult } from "./result.ts";

export async function runCapture(
	options: CaptureOptions,
	signal?: AbortSignal,
) {
	const result = await capture(withSignal(options, signal));
	signal?.throwIfAborted();
	writeResult(toResponse(result));
	if (!result.ok) process.exitCode = 1;
}

export async function runRefresh(
	options: RefreshOptions,
	signal?: AbortSignal,
) {
	const result = await refresh(withSignal(options, signal));
	signal?.throwIfAborted();
	writeResult(toResponse(result));
	if (!result.ok) process.exitCode = 1;
}

// Each stdin URL gets its own corpus under --out, and the fetch concurrency
// is split across the corpora that run at once.
export async function runBatchCapture(
	options: CaptureOptions[],
	signal?: AbortSignal,
) {
	const targets = batchTargets(options);
	const totalConcurrency = options[0]?.concurrency ?? defaultConcurrency;
	const workers = Math.min(4, targets.length, totalConcurrency);
	const perCorpus = Math.max(1, Math.floor(totalConcurrency / workers));
	const responses = await runBounded(
		targets,
		{ concurrency: workers, perOrigin: workers, key: () => "batch" },
		async (target) => {
			try {
				const result = await capture(
					withSignal({ ...target, concurrency: perCorpus }, signal),
				);
				return toResponse(result);
			} catch (error) {
				if (signal?.aborted) throw error;
				return failureResult({
					code: "DOCSNAP_ERROR",
					message: error instanceof Error ? error.message : String(error),
					next: "Fix the reported cause before retrying this URL.",
					retryable: false,
				});
			}
		},
	);
	signal?.throwIfAborted();
	const results = responses.map((response, index) => ({
		seedUrl: targets[index]!.url,
		...response,
	}));
	const succeeded = responses.filter((response) => response.ok).length;
	const failed = responses.length - succeeded;
	const data = { total: responses.length, succeeded, failed, results };
	if (failed === 0) {
		writeResult(
			successResult(
				data,
				`Captured ${succeeded} corpora.`,
				"Use each outputDir as a separate Markdown corpus.",
			),
		);
		return;
	}
	writeResult(
		failureResult({
			code: "BATCH_FAILED",
			message: `Captured ${succeeded} of ${responses.length} corpora. ${failed} failed.`,
			next: "Use completed corpora. Retry only failed URLs after fixing their reported cause.",
			retryable: false,
			details: data,
		}),
	);
	process.exitCode = 1;
}

function batchTargets(options: CaptureOptions[]) {
	const outputs = new Map<string, string>();
	return options.map((item) => {
		const { outDir: parent, ...rest } = item;
		const outDir = parent
			? join(parent, basename(defaultOutputDir(item.url)))
			: defaultOutputDir(item.url);
		const key = resolve(outDir);
		const prior = outputs.get(key);
		if (prior) {
			throw new InputError(
				`Batch URLs resolve to the same output directory: ${prior} and ${item.url}`,
				"Capture duplicate URLs separately with distinct --out directories.",
			);
		}
		outputs.set(key, item.url);
		return { ...rest, outDir };
	});
}

function withSignal<T extends object>(options: T, signal?: AbortSignal) {
	return signal ? { ...options, signal } : options;
}

function toResponse(result: CaptureResult) {
	const data = captureData(result.summary);
	if (result.ok) {
		return successResult(data, result.message, result.next, result.warnings);
	}
	return failureResult(
		{
			code: result.error?.code ?? "CAPTURE_FAILED",
			retryable: result.error?.retryable ?? false,
			message: result.message,
			next: result.next,
			details: data,
		},
		result.warnings,
	);
}

function captureData(summary: RunSummary) {
	return {
		seedUrl: summary.seedUrl,
		outputDir: summary.outDir,
		written: summary.written,
		failed: summary.failed,
		lowQuality: summary.lowQuality,
		qualityWarnings: summary.qualityWarnings || undefined,
		maxReached: summary.maxReached,
		discoveryTruncated: summary.discoveryTruncated || undefined,
		stopReason: summary.stopReason,
		retryAt: summary.retryAt,
		byFailureKind:
			Object.keys(summary.byFailureKind).length > 0
				? summary.byFailureKind
				: undefined,
		errors: summary.errors.length ? summary.errors : undefined,
		errorsOmitted: summary.errorsOmitted,
		changes: refreshChanges(summary.refresh),
		paths: {
			summary: join(summary.outDir, runFiles.summary),
			manifest: join(summary.outDir, runFiles.manifest),
		},
	};
}

function refreshChanges(refresh: RunSummary["refresh"]) {
	if (!refresh?.enabled) return;
	return {
		new: refresh.new,
		changed: refresh.changed,
		unchanged: refresh.unchanged,
		removed: refresh.removed,
		pages: refresh.changedPages.map((page) => ({
			change: page.change,
			path: page.outputPath ?? page.previousOutputPath,
		})),
	};
}
