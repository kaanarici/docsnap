import { candidateKey } from "../core/identity.ts";
import type { DiscoveredUrl } from "../core/types.ts";
import type { DiscoveryFrontier } from "../discover/frontier.ts";

// The order a crawl reads URLs in: the frontier's, each URL once, with no
// origin past its share of the concurrency. A URL whose origin is at its
// limit waits in that origin's line. A rate-limited origin gets no new
// requests; the URLs it would have served are skipped.
export type CrawlQueue = {
	// The next URL that may start now, counted as running.
	next(): DiscoveredUrl | undefined;
	finished(item: DiscoveredUrl): void;
	// Adds URLs to read whether or not a page like them was read before.
	revisit(items: readonly DiscoveredUrl[]): void;
	rateLimited(item: DiscoveredUrl): void;
	// Whether a rate-limited origin cost the crawl a URL.
	readonly skipped: boolean;
	// Whether nothing is left to read. Answering may move the frontier's next
	// URL into its origin's line, where it stays.
	exhausted(): boolean;
};

type Entry = { item: DiscoveredUrl; origin: string; order: number };

export function crawlQueue(
	frontier: DiscoveryFrontier,
	perOrigin: number,
	// How many URLs may wait behind busy origins before the queue stops
	// looking ahead: past them, discovery keeps the rest in its own order.
	lookahead: number,
): CrawlQueue {
	const seen = new Set<string>();
	const limited = new Set<string>();
	const running = new Map<string, number>();
	const started = new WeakMap<DiscoveredUrl, string>();
	// Waiting URLs by origin, oldest first.
	const lines = new Map<string, Entry[]>();
	let waiting = 0;
	let order = 0;
	let skipped = false;
	const busy = (origin: string) => (running.get(origin) ?? 0) >= perOrigin;
	const start = ({ item, origin }: Entry) => {
		running.set(origin, (running.get(origin) ?? 0) + 1);
		started.set(item, origin);
		return item;
	};
	const wait = (entry: Entry) => {
		const line = lines.get(entry.origin);
		if (line) line.push(entry);
		else lines.set(entry.origin, [entry]);
		waiting++;
	};
	// The frontier's next URL this crawl has not seen, from an origin that
	// has not rate-limited it.
	const pull = (): Entry | undefined => {
		for (;;) {
			const [item] = frontier.take(1);
			if (!item) return undefined;
			const key = candidateKey(item.url);
			if (seen.has(key)) continue;
			seen.add(key);
			const origin = new URL(item.url).origin;
			if (!limited.has(origin)) return { item, origin, order: order++ };
			skipped = true;
		}
	};
	// The oldest waiting URL whose origin has room.
	const ready = (): Entry | undefined => {
		let oldest: Entry | undefined;
		for (const [origin, [first]] of lines)
			if (first && !busy(origin) && (!oldest || first.order < oldest.order))
				oldest = first;
		if (!oldest) return undefined;
		const line = lines.get(oldest.origin);
		line?.shift();
		if (!line?.length) lines.delete(oldest.origin);
		waiting--;
		return oldest;
	};
	return {
		next() {
			const queued = ready();
			if (queued) return start(queued);
			while (waiting < lookahead) {
				const entry = pull();
				if (!entry) return undefined;
				if (!busy(entry.origin)) return start(entry);
				wait(entry);
			}
			return undefined;
		},
		finished(item) {
			const origin = started.get(item);
			if (origin === undefined) return;
			started.delete(item);
			running.set(origin, (running.get(origin) ?? 1) - 1);
		},
		revisit(items) {
			for (const item of items)
				wait({ item, origin: new URL(item.url).origin, order: order++ });
		},
		rateLimited(item) {
			const origin = started.get(item) ?? new URL(item.url).origin;
			limited.add(origin);
			const line = lines.get(origin);
			if (!line) return;
			waiting -= line.length;
			skipped = true;
			lines.delete(origin);
		},
		get skipped() {
			return skipped;
		},
		exhausted() {
			if (waiting > 0) return false;
			const entry = pull();
			if (!entry) return true;
			wait(entry);
			return false;
		},
	};
}
