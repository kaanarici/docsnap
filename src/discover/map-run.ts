import { captureDiscovered } from "../core/capture.ts";
import type { PipelineConfig } from "../core/types.ts";
import { failed } from "../fetch/result.ts";
import { closeChromeSession, createChromeSession } from "../render/session.ts";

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

export async function discoverMap(config: PipelineConfig) {
	const chrome = createChromeSession();
	try {
		const captured = await captureDiscovered(config, chrome);
		const urls = [
			...captured.records.map((record) => ({
				url: record.url,
				source: record.source,
				...(!record.ok
					? {
							fetched: failed(
								record.url,
								record.finalUrl,
								record.status,
								record.error,
								record.failureKind,
								record.redirects,
							),
						}
					: {}),
			})),
			...captured.listed,
		];
		const truncated =
			captured.discoveryTruncated || !!captured.stopReason || chrome.truncated;
		const render: PlanRenderSummary = {
			attempted: chrome.attempted,
			rendered: chrome.rendered,
			failed: chrome.failed,
			skipped: chrome.skipped,
			truncated: chrome.truncated,
			...(chrome.stopReason
				? {
						stopReason:
							chrome.stopReason === "budget"
								? ("budget" as const)
								: ("no_new_urls" as const),
					}
				: {}),
			...(chrome.unavailable ? { unavailable: chrome.unavailable } : {}),
		};
		return {
			urls,
			limit: captured.captureLimit,
			truncated,
			complete:
				captured.exhausted &&
				!truncated &&
				captured.records.every((record) => record.ok) &&
				!chrome.failed,
			...(chrome.attempted > 0 || chrome.truncated ? { render } : {}),
		};
	} finally {
		await closeChromeSession(chrome);
	}
}
