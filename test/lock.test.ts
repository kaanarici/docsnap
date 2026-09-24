import { expect, test } from "bun:test";
import { chmod, mkdir, utimes, writeFile } from "node:fs/promises";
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

test("of runs racing for one stale lock, exactly one takes it", async () => {
	const root = await tempDir("lock-race");
	for (let round = 0; round < 20; round++) {
		const lock = join(root, `lock-${round}`);
		await mkdir(lock);
		await writeFile(join(lock, "owner"), "2147483646 dead\n");
		const attempts = await Promise.allSettled(
			Array.from({ length: 8 }, () =>
				acquireLock(lock, { waitMs: 0, holder: "x" }),
			),
		);
		const won = attempts.flatMap((attempt) =>
			attempt.status === "fulfilled" ? [attempt.value] : [],
		);
		const refused = attempts.flatMap((attempt) =>
			attempt.status === "rejected" ? [String(attempt.reason)] : [],
		);
		expect({ round, won: won.length }).toEqual({ round, won: 1 });
		for (const reason of refused) expect(reason).toContain("in use");
		for (const release of won) await release();
	}
});

test("a lock whose owner is still being written is not taken over", async () => {
	const lock = join(await tempDir("lock-writing"), "lock");
	await mkdir(lock);
	// The owner file exists but its pid is not written yet.
	await writeFile(join(lock, "owner"), "");
	await expect(acquireLock(lock, { waitMs: 0, holder: "x" })).rejects.toThrow(
		"in use",
	);
	// One left that way by a crash, long ago.
	const past = new Date(Date.now() - 60_000);
	await utimes(join(lock, "owner"), past, past);
	await (await acquireLock(lock, { waitMs: 0, holder: "x" }))();
});

test("a lock whose owner cannot be read is refused, not taken over", async () => {
	const lock = join(await tempDir("lock-unreadable"), "lock");
	await mkdir(lock);
	const owner = join(lock, "owner");
	await writeFile(owner, `${process.pid} token\n`);
	await chmod(owner, 0o000);
	// Old enough that an owner not yet whole would be taken over.
	const past = new Date(Date.now() - 60_000);
	await utimes(owner, past, past);
	await expect(acquireLock(lock, { waitMs: 0, holder: "x" })).rejects.toThrow(
		"EACCES",
	);
});
