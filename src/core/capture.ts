import { resourceAllowed } from "../discover/corpus.ts";
import type { DiscoveryFrontier } from "../discover/frontier.ts";
import { startDiscovery } from "../discover/index.ts";
import { extractPage } from "../extract/html.ts";
import { fetchCandidate, fetchDiscovered } from "../fetch/candidate.ts";
import {
	conditionalRequestForPrior,
	type PriorState,
	recoverPriorPage,
} from "../output/prior.ts";
import type { ChromeSession } from "../render/session.ts";
import { discoveryAttemptLimit, maxGeneratedCapturePages } from "./config.ts";
import { createRecordIndex } from "./dedupe.ts";
import { candidateKey } from "./identity.ts";
import { type Inspection, inspectPage, recoverShell } from "./page.ts";
import { runBounded } from "./parallel.ts";
import type {
	DiscoveredUrl,
	DiscoveryResourceSeed,
	FetchedUrl,
	PageRecord,
	PageSuccess,
	PipelineConfig,
} from "./types.ts";

type PriorRecoveryUpdates = Parameters<typeof recoverPriorPage>[2];
export type CaptureOutcome = {
	records: PageRecord[];
	listed: DiscoveredUrl[];
	captureLimit: number;
	discoveryTruncated: boolean;
	exhausted: boolean;
	seedResource?: DiscoveryResourceSeed;
	stopReason?: "rate_limited";
	retryAt?: string;
};

// Map omits prior state and previews static indexes without fetching every leaf.
// Both commands use the same limits, traversal, inspection, and Chrome recovery.
export async function captureDiscovered(
	config: PipelineConfig,
	render: ChromeSession,
	prior?: PriorState,
): Promise<CaptureOutcome> {
	const pageConditional =
		prior && config.pageOnly
			? conditionalRequestForPrior(prior, { url: config.seedUrl })
			: undefined;
	const plannedLimit = discoveryAttemptLimit(config);
	const session = await startDiscovery(config, pageConditional, plannedLimit);
	const generated = !config.maxExplicit && session.llmsCorpus;
	const attemptLimit = generated ? maxGeneratedCapturePages : plannedLimit;
	const captureLimit = generated ? maxGeneratedCapturePages : config.max;
	const outcome: CaptureOutcome = {
		records: [],
		listed: [],
		captureLimit,
		discoveryTruncated: false,
		exhausted: false,
		...(session.seedResource ? { seedResource: session.seedResource } : {}),
	};
	const records = createRecordIndex();
	const seen = new Set<string>();
	const rateLimited = new Set<string>();
	const allowUrl = (url: string) => resourceAllowed(url, config);
	let attempted = 0;
	while (
		attempted < attemptLimit &&
		records.size + outcome.listed.length < captureLimit
	) {
		config.signal?.throwIfAborted();
		const batch = takeUnique(
			session.frontier,
			seen,
			Math.min(
				attemptLimit - attempted,
				captureLimit - records.size - outcome.listed.length,
			),
		);
		if (!batch.length) {
			outcome.exhausted = true;
			break;
		}
		attempted += batch.length;
		if (!prior && !session.frontier.expand) {
			for (const item of batch) {
				if (item.fetched && !item.fetched.ok)
					records.add(
						await extractPage({ source: item.source, result: item.fetched }),
					);
				else outcome.listed.push(item);
			}
			continue;
		}
		// Rendering waits in discovery order, while other workers keep fetching.
		// Only workers holding an app shell wait for the single Chrome renderer.
		const ready = batch.map(() =>
			Promise.withResolvers<Inspection | undefined>(),
		);
		let renderTail: Promise<unknown> = Promise.resolve();
		const rendered = config.render
			? ready.map((slot) => {
					const next = renderTail.then(async () => {
						const inspection = await slot.promise;
						if (inspection?.shell)
							await recoverShell(inspection, config, render);
					});
					renderTail = next.catch(() => {});
					return next;
				})
			: [];
		try {
			const inspections = await runBounded(
				batch.map((item, index) => ({ item, index })),
				{
					concurrency: config.concurrency,
					perOrigin: config.perOrigin,
					key: ({ item }) => new URL(item.url).origin,
				},
				async ({ item, index }) => {
					try {
						const origin = new URL(item.url).origin;
						if (rateLimited.has(origin)) return undefined;
						const input = await fetchDiscovered(
							item,
							config,
							prior
								? (candidate) => conditionalRequestForPrior(prior, candidate)
								: undefined,
							allowUrl,
						);
						if (!input.result.ok && input.result.status === 429) {
							rateLimited.add(origin);
							outcome.stopReason = "rate_limited";
							const retryAt = input.result.retryAt;
							if (
								retryAt &&
								(!outcome.retryAt ||
									Date.parse(retryAt) > Date.parse(outcome.retryAt))
							)
								outcome.retryAt = retryAt;
						}
						const recovered = prior
							? await recoverNotModified(input, config, prior, allowUrl)
							: undefined;
						let inspection: Inspection = recovered
							? { record: recovered, resources: { links: [] } }
							: await inspectPage(input, config);
						if (
							!config.preferMarkdown &&
							!recovered &&
							!inspection.record.ok &&
							["app_shell", "empty"].includes(inspection.record.failureKind) &&
							input.result.ok
						) {
							const result = await fetchCandidate(
								item,
								config,
								undefined,
								item.wasSeed ? undefined : allowUrl,
								allowUrl,
								input.result,
							);
							if (result !== input.result)
								inspection = await inspectPage({ ...input, result }, config);
						}
						ready[index]!.resolve(inspection);
						if (inspection.shell) await rendered[index];
						return inspection;
					} catch (error) {
						for (const slot of ready) slot.resolve(undefined);
						throw error;
					} finally {
						ready[index]!.resolve(undefined);
					}
				},
			);
			for (const inspection of inspections) {
				if (!inspection) continue;
				const { record, resources } = inspection;
				if (record.ok)
					session.frontier.observeLinks(record.finalUrl, record.links);
				session.frontier.observeLinks(record.finalUrl, resources.links);
				if (resources.next)
					session.frontier.observeLinks(record.finalUrl, [resources.next]);
				outcome.discoveryTruncated ||= Boolean(resources.truncated);
				records.add(record);
			}
		} finally {
			for (const slot of ready) slot.resolve(undefined);
			await renderTail;
		}
		if (outcome.stopReason) break;
	}
	if (!outcome.exhausted && !session.frontier.take(1).length)
		outcome.exhausted = true;
	outcome.records = records.values();
	outcome.discoveryTruncated ||= session.frontier.truncated;
	return outcome;
}

function takeUnique(
	frontier: DiscoveryFrontier,
	seen: Set<string>,
	limit: number,
) {
	const batch: DiscoveredUrl[] = [];
	while (batch.length < limit) {
		const pulled = frontier.take(limit - batch.length);
		if (pulled.length === 0) break;
		for (const item of pulled) {
			const key = candidateKey(item.url);
			if (seen.has(key)) continue;
			seen.add(key);
			batch.push(item);
		}
	}
	return batch;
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
			? await recoverPriorPage(config, previous, updates, prior.outputs)
			: undefined;
	if (recovered) {
		const updated: PageSuccess = { ...recovered, source: item.source };
		if (item.wasSeed) updated.wasSeed = true;
		return updated;
	}
	item.result = await fetchCandidate(
		{
			url: result.url,
			source: item.source,
			...(item.wasSeed ? { wasSeed: true as const } : {}),
		},
		config,
		undefined,
		allowUrl,
	);
	return undefined;
}
