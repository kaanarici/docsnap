import { expect, test } from "bun:test";
import type { DiscoveredUrl } from "../src/core/types.ts";
import { crawlQueue } from "../src/crawl/queue.ts";
import { staticDiscoveryFrontier } from "../src/discover/frontier.ts";

const found = (...urls: string[]): DiscoveredUrl[] =>
	urls.map((url) => ({ url, source: "crawl" }));

const urlsOf = (items: Array<DiscoveredUrl | undefined>) =>
	items.map((item) => item?.url);

test("takes each URL once, in order, within each origin's share", () => {
	const queue = crawlQueue(
		staticDiscoveryFrontier(
			found(
				"https://a.example/1",
				"https://a.example/2",
				"https://a.example/1/",
				"https://b.example/1",
				"https://a.example/3",
			),
		),
		2,
	);
	const first = [queue.next(), queue.next(), queue.next()];
	// The third a.example URL waits while two run; b.example goes ahead.
	expect(urlsOf(first)).toEqual([
		"https://a.example/1",
		"https://a.example/2",
		"https://b.example/1",
	]);
	expect(queue.next()).toBeUndefined();
	const [done] = first;
	if (done) queue.finished(done);
	// A trailing slash is the same page; the waiting URL goes next.
	expect(queue.next()?.url).toBe("https://a.example/3");
	expect(queue.exhausted()).toBe(true);
	expect(queue.skipped).toBe(false);
});

test("a rate-limited origin gets no new requests, and its URLs count as skipped", () => {
	const queue = crawlQueue(
		staticDiscoveryFrontier(
			found(
				"https://a.example/1",
				"https://a.example/2",
				"https://b.example/1",
				"https://a.example/3",
			),
		),
		1,
	);
	const limited = queue.next();
	expect(limited?.url).toBe("https://a.example/1");
	expect(queue.next()?.url).toBe("https://b.example/1");
	if (limited) {
		queue.finished(limited);
		queue.rateLimited(limited);
	}
	expect(queue.next()).toBeUndefined();
	expect(queue.skipped).toBe(true);
	expect(queue.exhausted()).toBe(true);
});
