import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, InputError } from "./errors.ts";

// A lock that never got its owner written is left from a crash between the
// two steps of taking it, once it is this old.
const ownerlessGraceMs = 10_000;

// Takes an exclusive lock: a directory holding its owner's pid. A lock whose
// owner process is gone, or that never got an owner, is taken over; a live
// one is waited on for waitMs, then refused. Returns the release function,
// which removes the lock only while this run still owns it.
export async function acquireLock(
	path: string,
	options: { waitMs: number; holder: string },
): Promise<() => Promise<void>> {
	const token = randomUUID();
	const owner = join(path, "owner");
	const started = Date.now();
	for (;;) {
		try {
			await mkdir(path);
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			const held = await readFile(owner, "utf8").catch(() => undefined);
			const pid = Number(held?.split(" ")[0]);
			const stale =
				held === undefined
					? await olderThan(path, ownerlessGraceMs)
					: !processAlive(pid);
			if (stale) {
				await rm(path, { recursive: true, force: true });
				continue;
			}
			if (Date.now() - started >= options.waitMs)
				throw new InputError(
					`${options.holder} is in use by another DocSnap run${pid ? ` (pid ${pid})` : ""}`,
					"Wait for that run to finish, or stop it.",
				);
			await Bun.sleep(250);
			continue;
		}
		try {
			await writeFile(owner, `${process.pid} ${token}\n`, { flag: "wx" });
		} catch (error) {
			await rm(path, { recursive: true, force: true });
			throw error;
		}
		return async () => {
			const held = await readFile(owner, "utf8").catch(() => "");
			if (held.trim().split(" ")[1] === token)
				await rm(path, { recursive: true, force: true });
		};
	}
}

function processAlive(pid: number) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

async function olderThan(path: string, ms: number) {
	try {
		return Date.now() - (await stat(path)).mtimeMs > ms;
	} catch (error) {
		// Released while we looked: try again.
		return errorCode(error) === "ENOENT";
	}
}
