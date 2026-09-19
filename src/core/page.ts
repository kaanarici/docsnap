import type { PageResources } from "../discover/nav.ts";
import { normalizeUrl, pathAllowed } from "../discover/url.ts";
import { type ExtractionOptions, extractPage } from "../extract/html.ts";
import { failed, filteredNonPageResult } from "../fetch/result.ts";
import {
	type ChromeSession,
	chromeBudgetMs,
	chromeStopped,
	needsChrome,
	renderChromePage,
	skipChrome,
} from "../render/session.ts";
import { maxGeneratedCapturePages } from "./config.ts";
import type { FetchedUrl, PageRecord, PipelineConfig } from "./types.ts";

export type Inspection = {
	record: PageRecord;
	resources: PageResources;
	shell?: FetchedUrl;
};

export async function inspectPage(
	input: FetchedUrl,
	config: PipelineConfig,
	options?: ExtractionOptions,
): Promise<Inspection> {
	let resources: PageResources = { links: [] };
	const record = await extractPage(
		rejectFilteredFinal(input, config),
		(value) => {
			resources = value;
		},
		options,
	);
	const inspection: Inspection = { record, resources };
	if (config.render && needsChrome(record) && input.result.ok)
		inspection.shell = input;
	return inspection;
}

export async function recoverShell(
	inspection: Inspection,
	config: PipelineConfig,
	session: ChromeSession,
	options?: ExtractionOptions,
) {
	const input = inspection.shell!;
	delete inspection.shell;
	if (chromeStopped(session)) {
		skipChrome(
			session,
			1,
			session.unavailable ? undefined : (session.stopReason ?? "no_recovery"),
		);
		return;
	}
	const rendered = await renderChromePage(
		session,
		input,
		config,
		chromeBudgetMs(config) - session.renderMs,
	);
	if (!rendered) {
		skipChrome(session, 1);
		return;
	}
	if (!rendered.ok) {
		session.failed++;
		session.misses++;
		if (!inspection.record.ok) {
			inspection.record.error = `client render: ${rendered.error.slice(0, 300)}`;
			if (rendered.kind === "timeout")
				inspection.record.failureKind = "timeout";
		}
		return;
	}
	session.rendered++;
	const page = rejectFilteredFinal(
		{ ...input, result: rendered.result },
		config,
	);
	const record = await extractPage(
		page,
		(resources) => {
			const links = [
				...new Set([
					...inspection.resources.links,
					...(inspection.resources.next ? [inspection.resources.next] : []),
					...resources.links,
				]),
			];
			inspection.resources = {
				...resources,
				links: links.slice(0, maxGeneratedCapturePages),
				truncated:
					inspection.resources.truncated ||
					resources.truncated ||
					links.length > maxGeneratedCapturePages,
			};
		},
		options,
	);
	if (!record.ok) {
		session.misses++;
		if (!page.result.ok || options?.fragment !== undefined)
			inspection.record = record;
		return;
	}
	session.recovered++;
	session.misses = 0;
	record.byteSource = "chrome";
	delete record.etag;
	delete record.lastModified;
	inspection.record = record;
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
