import { expect, test } from "bun:test";
import type { z } from "zod";
import type { CachedPage } from "../src/core/cache.ts";
import type { cachedPageSchema } from "../src/write/cache.ts";

// True only when A and B are the same type, optional fields included.
type Same<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;

test("a cache record's schema reads back exactly the page a crawl stores", () => {
	// The type checker holds this: a field added to pages must be added to
	// the record too, or reusing an unchanged page would drop it.
	const same: Same<z.output<typeof cachedPageSchema>, CachedPage> = true;
	expect(same).toBe(true);
});
