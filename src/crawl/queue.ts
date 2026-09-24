import { candidateKey } from "../core/identity.ts";
import type { DiscoveredUrl } from "../core/types.ts";
import type { DiscoveryFrontier } from "../discover/frontier.ts";

// The order a crawl reads URLs in: the frontier's, each URL once, with no
// origin past its share of the concurrency. A rate-limited origin gets no
// new requests; the URLs it would have served are skipped.
export type CrawlQueue = {
	// The next URL that may start now, counted as running.
	next(): DiscoveredUrl | undefined;
	finished(item: DiscoveredUrl): void;
	rateLimited(item: DiscoveredUrl): void;
	// Whether a rate-limited origin cost the crawl a URL.
	readonly skipped: boolean;
	// Whether every URL discovery has found was taken.
	exhausted(): boolean;
};

export function crawlQueue(
	frontier: DiscoveryFrontier,
	perOrigin: number,
): CrawlQueue {
	const seen = new Set<string>();
	const limited = new Set<string>();
	const running = new Map<string, number>();
	// URLs whose origin is at its limit wait here, in order.
	let waiting: DiscoveredUrl[] = [];
	let skipped = false;
	const originOf = (item: DiscoveredUrl) => new URL(item.url).origin;
	const busy = (item: DiscoveredUrl) =>
		(running.get(originOf(item)) ?? 0) >= perOrigin;
	const start = (item: DiscoveredUrl) => {
		const origin = originOf(item);
		running.set(origin, (running.get(origin) ?? 0) + 1);
		return item;
	};
	const unseen = (): DiscoveredUrl | undefined => {
		for (;;) {
			const [item] = frontier.take(1);
			if (!item) return undefined;
			const key = candidateKey(item.url);
			if (seen.has(key)) continue;
			seen.add(key);
			if (!limited.has(originOf(item))) return item;
			skipped = true;
		}
	};
	return {
		next() {
			if (limited.size) {
				const allowed = waiting.filter((item) => !limited.has(originOf(item)));
				skipped ||= allowed.length < waiting.length;
				waiting = allowed;
			}
			const index = waiting.findIndex((item) => !busy(item));
			const [ready] = index < 0 ? [] : waiting.splice(index, 1);
			if (ready) return start(ready);
			for (let item = unseen(); item; item = unseen()) {
				if (!busy(item)) return start(item);
				waiting.push(item);
			}
			return undefined;
		},
		finished(item) {
			const origin = originOf(item);
			running.set(origin, (running.get(origin) ?? 1) - 1);
		},
		rateLimited(item) {
			limited.add(originOf(item));
		},
		get skipped() {
			return skipped;
		},
		exhausted: () => waiting.length === 0 && unseen() === undefined,
	};
}
