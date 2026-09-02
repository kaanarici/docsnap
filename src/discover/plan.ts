import { discoveryAttemptLimit } from "../core/config.ts";
import { candidateKey } from "../core/identity.ts";
import type {
	ConditionalRequest,
	DiscoveredUrl,
	DiscoveryResourceSeed,
	PipelineConfig,
} from "../core/types.ts";
import { fetchMany } from "../fetch/candidate.ts";
import {
	type ChromeSession,
	chromeBudgetMs,
	chromeStopped,
	needsChromeFetch,
	renderChromePage,
	skipChrome,
} from "../render/session.ts";
import { resourceAllowed } from "./corpus.ts";
import { startDiscovery } from "./index.ts";
import type { PageResources } from "./nav.ts";
import { seedInputUrl } from "./seed.ts";
import { topicScore } from "./topic.ts";
import { scopeFromSeed } from "./url.ts";

export type PlannedCandidate = DiscoveredUrl & {
	order: number;
	score: number;
	resources?: PageResources;
};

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

export type CapturePlan = {
	candidates: PlannedCandidate[];
	attemptLimit: number;
	truncated: boolean;
	rateLimited: boolean;
	seedResource?: DiscoveryResourceSeed;
	render?: PlanRenderSummary;
};

export type PlanOptions = {
	pageConditional?: ConditionalRequest;
	conditionalFor?: (item: DiscoveredUrl) => ConditionalRequest | undefined;
	priorLinks?: (item: {
		url: string;
		finalUrl: string;
	}) => string[] | undefined;
	chrome?: ChromeSession;
};

const seedScore = -1_000_000_000;

// Plans the whole candidate list before anything is captured. Crawl frontiers
// are expanded in a fixed order with order-preserving batch fetches, so the
// same site state yields the same list every run.
export async function planCapture(
	config: PipelineConfig,
	options: PlanOptions = {},
): Promise<CapturePlan> {
	const attemptLimit = discoveryAttemptLimit(config);
	const session = await startDiscovery(
		config,
		options.pageConditional,
		attemptLimit,
	);
	const seed = seedInputUrl(config.seedUrl);
	const scope = scopeFromSeed(seed);
	const expand = session.frontier.expand;
	const allowResource = (url: string) => resourceAllowed(url, config);
	const seen = new Set<string>();
	const candidates: PlannedCandidate[] = [];
	const shells: PlannedCandidate[] = [];
	const renderErrors: NonNullable<PlanRenderSummary["errors"]> = [];
	const batchSize = Math.max(1, config.concurrency);
	let renderDeadline: number | undefined;
	let rateLimited = false;

	const admit = (item: DiscoveredUrl): PlannedCandidate => {
		const candidate: PlannedCandidate = {
			...item,
			order: candidates.length,
			score: item.wasSeed ? seedScore : topicScore(item.url, seed, scope),
		};
		candidates.push(candidate);
		return candidate;
	};

	const expandWithChrome = async () => {
		const chrome = options.chrome;
		if (
			!config.render ||
			!chrome ||
			!expand ||
			shells.length === 0 ||
			chromeStopped(chrome)
		) {
			return false;
		}
		renderDeadline ??= performance.now() + chromeBudgetMs(config, attemptLimit);
		const shell = shells.shift()!;
		const queuedBefore = session.frontier.queued;
		const rendered = await renderChromePage(
			chrome,
			{ ...shell, result: shell.fetched! },
			config,
			renderDeadline - performance.now(),
		);
		if (!rendered) {
			skipChrome(chrome, shells.length);
			shells.length = 0;
			return false;
		}
		if (rendered.ok && rendered.result.ok) {
			chrome.rendered++;
			shell.fetched = rendered.result;
			shell.resources = session.frontier.observe(rendered.result);
			chrome.misses =
				session.frontier.queued > queuedBefore ? 0 : chrome.misses + 1;
		} else {
			chrome.failed++;
			chrome.misses++;
			if (renderErrors.length < 5) {
				renderErrors.push({
					url: shell.fetched!.finalUrl,
					kind: rendered.ok ? "render" : rendered.kind,
					error: (
						(rendered.ok ? rendered.result.error : rendered.error) ??
						"client render failed"
					).slice(0, 300),
				});
			}
		}
		if (chromeStopped(chrome)) {
			skipChrome(
				chrome,
				shells.length,
				chrome.unavailable ? undefined : (chrome.stopReason ?? "no_new_urls"),
			);
			shells.length = 0;
		}
		return true;
	};

	while (candidates.length < attemptLimit) {
		config.signal?.throwIfAborted();
		const pulled = session.frontier.take(
			Math.min(batchSize, attemptLimit - candidates.length),
		);
		if (pulled.length === 0) {
			if (await expandWithChrome()) continue;
			break;
		}
		const batch = pulled.filter((item) => {
			const key = candidateKey(item.url);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		if (batch.length === 0) continue;
		if (!expand) {
			for (const item of batch) admit(item);
			continue;
		}
		const unfetched = batch.filter((item) => !item.fetched);
		const fetched = await fetchMany(
			unfetched,
			config,
			options.conditionalFor,
			allowResource,
		);
		const results = new Map(
			unfetched.map((item, index) => [item, fetched[index]!.result]),
		);
		for (const item of batch) {
			const result = results.get(item);
			const candidate = admit(result ? { ...item, fetched: result } : item);
			if (!result) continue;
			if (result.ok && result.notModified) {
				const links = options.priorLinks?.({
					url: result.url,
					finalUrl: result.finalUrl,
				});
				if (links) session.frontier.observeLinks(result.finalUrl, links);
				continue;
			}
			candidate.resources = session.frontier.observe(result);
			if (needsChromeFetch(result)) shells.push(candidate);
		}
		if (
			fetched.length > 0 &&
			fetched.every((page) => !page.result.ok && page.result.status === 429)
		) {
			rateLimited = true;
			break;
		}
	}

	const plan: CapturePlan = {
		candidates: sortCandidates(candidates),
		attemptLimit,
		truncated: session.frontier.truncated || rateLimited,
		rateLimited,
	};
	if (session.seedResource) plan.seedResource = session.seedResource;
	const chrome = options.chrome;
	if (chrome && (chrome.attempted > 0 || chrome.truncated)) {
		plan.render = renderSummary(chrome, renderErrors);
	}
	return plan;
}

function sortCandidates(candidates: PlannedCandidate[]) {
	return [...candidates].sort(
		(a, b) =>
			Number(Boolean(b.wasSeed)) - Number(Boolean(a.wasSeed)) ||
			a.score - b.score ||
			a.order - b.order ||
			(a.url < b.url ? -1 : a.url > b.url ? 1 : 0),
	);
}

function renderSummary(
	chrome: ChromeSession,
	errors: NonNullable<PlanRenderSummary["errors"]>,
): PlanRenderSummary {
	const summary: PlanRenderSummary = {
		attempted: chrome.attempted,
		rendered: chrome.rendered,
		failed: chrome.failed,
		skipped: chrome.skipped,
		truncated: chrome.truncated,
	};
	if (chrome.stopReason === "budget" || chrome.stopReason === "no_new_urls") {
		summary.stopReason = chrome.stopReason;
	}
	if (chrome.unavailable) summary.unavailable = chrome.unavailable;
	if (errors.length) summary.errors = errors;
	return summary;
}
