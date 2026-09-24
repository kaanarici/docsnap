import { expect, test } from "bun:test";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireLock } from "../src/core/lock.ts";
import { tempDir } from "./fixtures.ts";

test("one holder at a time, and a released lock can be taken again", async () => {
	const lock = join(await tempDir("lock"), "lock");
	const release = await acquireLock(lock, { waitMs: 0, holder: "the folder" });
	await expect(
		acquireLock(lock, { waitMs: 0, holder: "the folder" }),
	).rejects.toThrow(
		`the folder is in use by another DocSnap run (pid ${process.pid})`,
	);
	await release();
	const again = await acquireLock(lock, { waitMs: 0, holder: "the folder" });
	await again();
});

test("a waiting run takes the lock when its holder releases it", async () => {
	const lock = join(await tempDir("lock-wait"), "lock");
	const release = await acquireLock(lock, { waitMs: 0, holder: "x" });
	setTimeout(() => void release(), 300);
	const next = await acquireLock(lock, { waitMs: 5_000, holder: "x" });
	await next();
});

test("takes over a lock whose owner died or never wrote itself down", async () => {
	const root = await tempDir("lock-stale");
	const dead = join(root, "dead");
	await mkdir(dead);
	await writeFile(join(dead, "owner"), "2147483646 token\n");
	await (await acquireLock(dead, { waitMs: 0, holder: "x" }))();
	// A crash between creating the lock and naming its owner, long ago.
	const ownerless = join(root, "ownerless");
	await mkdir(ownerless);
	const past = new Date(Date.now() - 60_000);
	await utimes(ownerless, past, past);
	await (await acquireLock(ownerless, { waitMs: 0, holder: "x" }))();
	// A fresh ownerless lock is someone taking it right now.
	const fresh = join(root, "fresh");
	await mkdir(fresh);
	await expect(acquireLock(fresh, { waitMs: 0, holder: "x" })).rejects.toThrow(
		"in use",
	);
});
