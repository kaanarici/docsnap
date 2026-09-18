import { join } from "node:path";
import type { RunSummary } from "../core/types.ts";
import {
	type CaptureOptions,
	type CaptureResult,
	capture,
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
		contentTrust: summary.contentTrust,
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
