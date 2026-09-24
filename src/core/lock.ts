import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, InputError, isNotFound } from "./errors.ts";
import { readStateFile } from "./fs-safety.ts";

// A lock whose owner file is missing or not yet whole was left by a crash
// while it was taken, once it has been that way this long.
const unnamedGraceMs = 10_000;
const maxOwnerBytes = 4096;

// Takes an exclusive lock: a directory, which only one run can create,
// holding a file that names its owner's pid. A lock whose owner process is
// gone, or that never got its owner named, is taken over; a live one is
// waited on for waitMs, then refused. Returns the release function, which
// removes the lock only while this run still owns it.
export async function acquireLock(
	path: string,
	options: { waitMs: number; holder: string },
): Promise<() => Promise<void>> {
	const token = randomUUID();
	const owner = join(path, "owner");
	const self = `${process.pid} ${token}\n`;
	const started = Date.now();
	for (;;) {
		if (await createDirectory(path)) {
			try {
				if (await nameOwner(owner, self)) break;
			} catch (error) {
				// A lock this run created but could not name is no lock. What
				// stopped the naming is the error to report; a lock left behind
				// is unnamed, and the next run takes it over.
				await rmdir(path).catch(() => undefined);
				throw error;
			}
			continue;
		}
		const held = await readOwner(owner);
		if (await isStale(path, held)) {
			if (await takeOver(path, owner, held, self, token)) break;
			continue;
		}
		if (Date.now() - started >= options.waitMs)
			throw new InputError(
				`${options.holder} is in use by another DocSnap run${held && "pid" in held ? ` (pid ${held.pid})` : ""}`,
				"Wait for that run to finish, or stop it.",
			);
		await Bun.sleep(250);
	}
	return async () => {
		const current = await readOwner(owner);
		if (current && "token" in current && current.token === token)
			await rm(path, { recursive: true, force: true });
	};
}

// A lock's owner as its file names it: the run's pid and token, once the
// file is whole. It is written in one call, but a reader can come between
// the file's creation and that write, and then only the file's age says
// whether a run is naming itself or crashed doing so.
type Owner = { pid: number; token: string } | { writtenMs: number };

async function readOwner(file: string): Promise<Owner | undefined> {
	let writtenMs: number;
	try {
		writtenMs = (await lstat(file)).mtimeMs;
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
	const text = await readStateFile(file, maxOwnerBytes).then(
		(bytes) => bytes?.toString("utf8"),
		(error: unknown) => {
			// readStateFile refuses without an error code a file that grew
			// while read, which is still being written, and one too big, not
			// a file, or a link, which DocSnap did not write: none names an
			// owner. A read that failed, such as one denied, leaves the owner
			// unknown, and that is the caller's to see.
			if (errorCode(error)) throw error;
			return undefined;
		},
	);
	const [, pid, token] = /^(\d+) (\S+)\n$/.exec(text ?? "") ?? [];
	return pid && token ? { pid: Number(pid), token } : { writtenMs };
}

// Whether a lock's owner is gone: its process no longer runs, or it was
// never named whole and the lock has sat that way past the grace period.
async function isStale(path: string, owner: Owner | undefined) {
	if (owner && "pid" in owner) return !processAlive(owner.pid);
	let since = owner?.writtenMs;
	if (since === undefined)
		try {
			since = (await lstat(path)).mtimeMs;
		} catch (error) {
			// Released while we looked: try again.
			if (isNotFound(error)) return true;
			throw error;
		}
	return Date.now() - since > unnamedGraceMs;
}

// Takes over a stale lock without ever removing it, so no other run can
// create it meanwhile. A lock without an owner file gets this run's, unless
// another run's comes first. A stale owner file is first moved to a name
// only this run uses, and replaced only if what was moved is itself stale:
// another run may have taken the lock over since it was judged, and then
// its owner file goes back.
async function takeOver(
	path: string,
	owner: string,
	held: Owner | undefined,
	self: string,
	token: string,
): Promise<boolean> {
	const info = await lstat(path).catch((error: unknown) => {
		if (isNotFound(error)) return undefined;
		throw error;
	});
	if (!info) return false;
	if (!info.isDirectory())
		throw new Error(`Refusing to take over ${path}: it is not a directory`);
	if (!held) return nameOwner(owner, self);
	const claimed = `${owner}.${token}`;
	try {
		await rename(owner, claimed);
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
	const moved = await readOwner(claimed);
	if (!moved) return false;
	if (!(await isStale(path, moved))) {
		// The owner file goes back, unless the lock was released meanwhile
		// and took it along. Any other failure is thrown: it would leave a
		// live run's lock unnamed, for the next run to take over.
		await rename(claimed, owner).catch((error: unknown) => {
			if (!isNotFound(error)) throw error;
		});
		return false;
	}
	const named = await nameOwner(owner, self);
	await rm(claimed, { recursive: true, force: true });
	return named;
}

// Creates the lock's directory; false when it already exists.
async function createDirectory(path: string) {
	try {
		await mkdir(path);
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	}
}

// Names this run the lock's owner, unless another run's name comes first
// or the lock is gone.
async function nameOwner(owner: string, self: string) {
	try {
		await writeFile(owner, self, { flag: "wx" });
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST" || isNotFound(error)) return false;
		throw error;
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
