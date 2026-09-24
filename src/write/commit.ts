import { randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	open,
	readFile,
	realpath,
	rename,
	rmdir,
	stat,
	unlink,
} from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { z } from "zod";
import { errorMessage, InputError, isNotFound } from "../core/errors.ts";
import {
	exists,
	readStateFile,
	realPathIsInside,
	resolveSafeRelativePath,
} from "../core/fs-safety.ts";
import { parseWith } from "../core/json.ts";
import { cacheIndex, cacheIndexFile } from "./cache.ts";
import {
	folderIndex,
	folderIndexName,
	journalPath,
	maxIndexBytes,
	stagingDir,
	stateDir,
} from "./layout.ts";

// A folder changes as one commit. Its journal is written before any file
// moves: move each staged file into place, remove the files no page owns
// any more, then write the folder's index and its page cache's. Every step
// can run again, so the next run finishes a commit a crash interrupted.
const journal = z.object({
	index: folderIndex,
	// Each staged file: its name in staging, and its path in the folder.
	files: z.array(z.tuple([z.string(), z.string()])),
	removals: z.array(z.string()),
	cache: cacheIndex.exactOptional(),
});

export type CommitPlan = z.infer<typeof journal>;

// A journal holds both indexes and the files to move.
const maxJournalBytes = 2 * maxIndexBytes;

export async function commit(root: string, plan: CommitPlan): Promise<void> {
	await drain(commitSteps(root, plan));
}

// The commit one step at a time: the journal, each staged file, each
// removal, each index, then dropping the journal. A crash can stop it after
// any step.
export async function* commitSteps(
	root: string,
	plan: CommitPlan,
): AsyncGenerator<void> {
	await writeAtomic(root, journalPath(root), `${JSON.stringify(plan)}\n`);
	yield;
	yield* applySteps(root, plan);
	await unlink(journalPath(root));
	yield;
}

// Finishes a commit a crash interrupted, from its journal. A journal that
// cannot be read whole stops the run instead: its staged files stay, and
// nothing moves until someone decides what to do with them.
export async function replayCommit(root: string): Promise<void> {
	const path = journalPath(root);
	const recover = `Remove ${path} and ${stagingDir(root)} to abandon that commit, then run again to rewrite the folder.`;
	let bytes: Buffer | undefined;
	try {
		bytes = await readStateFile(path, maxJournalBytes);
	} catch (error) {
		throw new InputError(errorMessage(error), recover);
	}
	if (!bytes) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch {}
	const plan = parseWith(journal, parsed);
	if (!plan)
		throw new InputError(
			`${path} is damaged, so the commit it records cannot be finished`,
			recover,
		);
	await drain(applySteps(root, plan));
	await unlink(path);
}

// The steps after the journal, each of which can run again: a staged file
// already moved is gone, a removed file stays removed, and the indexes are
// rewritten whole. A file that already holds the staged bytes is left alone.
async function* applySteps(
	root: string,
	plan: CommitPlan,
): AsyncGenerator<void> {
	const staging = stagingDir(root);
	const directories = new Set<string>([root]);
	for (const [name, file] of plan.files) {
		const from = resolveSafeRelativePath(staging, name);
		const target = resolveSafeRelativePath(root, file);
		if (!from || !target)
			throw new Error(`Refusing to write outside the folder: ${file}`);
		if (await exists(from)) {
			await ensureDirectory(root, dirname(target), directories);
			if (await sameContent(from, target, file)) await unlink(from);
			else await rename(from, target);
		}
		yield;
	}
	for (const file of plan.removals) {
		await removeOwned(root, file);
		yield;
	}
	await writeIfChanged(
		root,
		join(root, folderIndexName),
		`${JSON.stringify(plan.index, null, 2)}\n`,
	);
	yield;
	if (plan.cache) {
		await writeIfChanged(
			root,
			join(root, cacheIndexFile),
			`${JSON.stringify(plan.cache)}\n`,
		);
		yield;
	}
}

async function drain(steps: AsyncIterable<void>) {
	for await (const _ of steps);
}

// An index that cannot be read back is replaced, never followed.
async function writeIfChanged(root: string, path: string, content: string) {
	const current = await readStateFile(path, maxIndexBytes).catch(
		() => undefined,
	);
	if (!current?.equals(Buffer.from(content)))
		await writeAtomic(root, path, content);
}

// Replaces target through a temporary file, syncing the file before the
// rename and the directory after it: the journal and the indexes are what
// the next run trusts after a crash. Page files are not synced one by one.
async function writeAtomic(root: string, target: string, content: string) {
	// The file is written in the folder's state directory, so one a crash
	// leaves behind is never among the pages.
	const temp = join(root, stateDir, `${basename(target)}.${randomUUID()}.tmp`);
	const file = await open(temp, "wx", 0o644);
	try {
		try {
			await file.writeFile(content);
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temp, target);
	} catch (error) {
		await unlink(temp).catch(() => undefined);
		throw error;
	}
	await syncDirectory(dirname(target));
}

async function syncDirectory(path: string) {
	try {
		const directory = await open(path, "r");
		try {
			await directory.sync();
		} finally {
			await directory.close();
		}
	} catch {
		// A file system that cannot sync a directory has still renamed.
	}
}

// Whether target already holds staged's bytes. A target that is a symlink
// or not a file is never replaced, except that a symlink among DocSnap's own
// state is replaced rather than followed.
async function sameContent(staged: string, target: string, file: string) {
	let existing: Awaited<ReturnType<typeof lstat>>;
	try {
		existing = await lstat(target);
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
	if (existing.isSymbolicLink() && file.startsWith(`${stateDir}/`))
		return false;
	if (existing.isSymbolicLink() || !existing.isFile())
		throw new Error(`Refusing to replace a non-file: ${file}`);
	if (existing.size !== (await stat(staged)).size) return false;
	return (await readFile(staged)).equals(await readFile(target));
}

// Creates each missing directory below root, refusing symlinks and files
// in the way so no write can leave the folder.
async function ensureDirectory(
	root: string,
	target: string,
	directories: Set<string>,
) {
	if (directories.has(target)) return;
	const parts = target.slice(root.length).split(sep).filter(Boolean);
	let current = root;
	for (const part of parts) {
		current = join(current, part);
		if (directories.has(current)) continue;
		try {
			const info = await lstat(current);
			if (info.isSymbolicLink() || !info.isDirectory())
				throw new Error(`Refusing to write through ${current}`);
		} catch (error) {
			if (!isNotFound(error)) throw error;
			await mkdir(current, { mode: 0o755 });
		}
		directories.add(current);
	}
}

// Removes a file an earlier run wrote, then any directories it leaves empty.
// A directory replaced by a symlink is never followed out of the folder.
async function removeOwned(root: string, file: string) {
	const target = resolveSafeRelativePath(root, file);
	if (!target) return;
	if (!(await realPathIsInside(await realpath(root), dirname(target))))
		throw new Error(`Refusing to remove ${file} through a link out of ${root}`);
	try {
		const info = await lstat(target);
		if (!info.isFile()) return;
		await unlink(target);
	} catch (error) {
		if (isNotFound(error)) return;
		throw error;
	}
	for (
		let dir = dirname(target);
		dir.startsWith(`${root}${sep}`);
		dir = dirname(dir)
	) {
		try {
			await rmdir(dir);
		} catch {
			return;
		}
	}
}
