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
		8,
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
		8,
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

test("a busy origin keeps only a bounded line, and the rest waits in discovery", () => {
	const urls = found(
		...Array.from({ length: 100 }, (_, index) => `https://a.example/${index}`),
	);
	const frontier = staticDiscoveryFrontier(urls);
	const queue = crawlQueue(frontier, 1, 4);
	const running = queue.next();
	expect(running?.url).toBe("https://a.example/0");
	expect(queue.next()).toBeUndefined();
	// Four wait behind the running one; the frontier still holds the rest.
	expect(frontier.take(1000)).toHaveLength(95);
	if (running) queue.finished(running);
	expect(queue.next()?.url).toBe("https://a.example/1");
	// Asking whether the queue is done does not lose a URL.
	const done = crawlQueue(
		staticDiscoveryFrontier(found("https://b.example/")),
		1,
		4,
	);
	expect(done.exhausted()).toBe(false);
	expect(done.next()?.url).toBe("https://b.example/");
	expect(done.exhausted()).toBe(true);
});
