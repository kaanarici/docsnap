import { candidateKey } from "../core/identity.ts";
import type {
	DiscoveredUrl,
	DiscoveryResourceSeed,
	PipelineConfig,
} from "../core/types.ts";
import { closeChromeSession, createChromeSession } from "../render/session.ts";
import {
	type CapturePlan,
	type PlanRenderSummary,
	planCapture,
} from "./plan.ts";

type DiscoveryRun = {
	urls: DiscoveredUrl[];
	seedResource?: DiscoveryResourceSeed;
	render?: PlanRenderSummary;
	complete?: boolean;
	truncated?: boolean;
};

// map returns the same candidate window a capture would take from the plan.
export async function discoverMap(
	config: PipelineConfig,
): Promise<DiscoveryRun> {
	const chrome = createChromeSession();
	let plan: CapturePlan;
	try {
		plan = await planCapture(config, { chrome });
	} finally {
		await closeChromeSession(chrome);
	}
	const urls: DiscoveredUrl[] = [];
	const seen = new Set<string>();
	let slots = 0;
	let exhausted = true;
	for (const candidate of plan.candidates) {
		if (slots >= config.max) {
			exhausted = false;
			break;
		}
		const {
			order: _order,
			score: _score,
			resources: _resources,
			...item
		} = candidate;
		const result = item.fetched;
		const keys = [
			candidateKey(item.url),
			...(result?.ok ? [candidateKey(result.finalUrl)] : []),
		];
		if (keys.some((key) => seen.has(key))) continue;
		for (const key of keys) seen.add(key);
		if (result && !result.ok) {
			urls.push(item);
			continue;
		}
		urls.push(releaseSuccessfulFetch(item));
		if (config.maxExplicit || item.source !== "llms") slots++;
	}
	const run: DiscoveryRun = {
		urls,
		truncated: plan.truncated || Boolean(plan.render?.truncated),
		complete:
			exhausted &&
			!plan.truncated &&
			urls.every((entry) => !entry.fetched || entry.fetched.ok) &&
			!plan.render?.failed &&
			!plan.render?.truncated,
	};
	if (plan.seedResource) run.seedResource = plan.seedResource;
	if (plan.render) run.render = plan.render;
	return run;
}

function releaseSuccessfulFetch(item: DiscoveredUrl): DiscoveredUrl {
	if (!item.fetched?.ok) return item;
	const { fetched: _fetched, ...released } = item;
	return released;
}
