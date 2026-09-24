import { constants, realpathSync } from "node:fs";
import { type FileHandle, lstat, open, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
} from "node:path";
import { errorCode, InputError, isNotFound } from "./errors.ts";

const protectedHomeDirs = new Set([
	"Applications",
	"Desktop",
	"Documents",
	"Downloads",
	"Library",
	"Movies",
	"Music",
	"Pictures",
	"Public",
]);

// Whether anything is at path, a symlink included. Errors other than a
// missing path are thrown.
export async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
}

export function isInsideOrSame(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path === "" || (!path.startsWith("..") && !parse(path).root);
}

function isSafeRelativePath(path: string): boolean {
	return (
		path.trim() !== "" &&
		!isAbsolute(path) &&
		!isWindowsAbsolute(path) &&
		!path.split(/[\\/]+/).includes("..")
	);
}

export function resolveSafeRelativePath(
	root: string,
	path: string,
): string | undefined {
	if (!isSafeRelativePath(path)) return undefined;
	const base = resolve(root);
	const target = resolve(base, path);
	return isInsideOrSame(base, target) ? target : undefined;
}

export async function realPathIsInside(
	root: string,
	target: string,
): Promise<boolean> {
	let current = resolve(target);
	for (;;) {
		try {
			return isInsideOrSame(root, await realpath(current));
		} catch (error) {
			if (!isNotFound(error)) throw error;
			const next = dirname(current);
			if (next === current) return false;
			current = next;
		}
	}
}

// Reads a file DocSnap keeps its own state in: never through a symlink and
// never past maxBytes, so a link or a huge file in its place fails instead
// of being followed or read into memory. Undefined when there is no file.
export async function readStateFile(
	path: string,
	maxBytes: number,
): Promise<Buffer | undefined> {
	return withStateFile(path, async (file, size) => {
		if (size > maxBytes)
			throw new Error(
				`Refusing to read ${path}: it is larger than ${
					maxBytes % 2 ** 20 ? `${maxBytes} bytes` : `${maxBytes / 2 ** 20} MB`
				}`,
			);
		// Room for one byte more than the file holds tells a file that grew.
		const buffer = Buffer.allocUnsafe(size + 1);
		const length = await readInto(file, buffer, 0);
		if (length === buffer.length)
			throw new Error(`Refusing to read ${path}: it grew while being read`);
		return buffer.subarray(0, length);
	});
}

// The last maxBytes of a state file that only grows, such as a log: its
// newest records, read as readStateFile reads a whole file.
export async function readStateTail(
	path: string,
	maxBytes: number,
): Promise<Buffer | undefined> {
	return withStateFile(path, async (file, size) => {
		const start = Math.max(0, size - maxBytes);
		const buffer = Buffer.allocUnsafe(size - start);
		return buffer.subarray(0, await readInto(file, buffer, start));
	});
}

async function withStateFile<T>(
	path: string,
	read: (file: FileHandle, size: number) => Promise<T>,
): Promise<T | undefined> {
	let file: FileHandle;
	try {
		// O_NONBLOCK keeps a FIFO in the file's place from stalling the open.
		file = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throwIfLink(error, `Refusing to read ${path}`);
		throw error;
	}
	try {
		const info = await file.stat();
		if (!info.isFile())
			throw new Error(`Refusing to read ${path}: it is not a file`);
		return await read(file, info.size);
	} finally {
		await file.close();
	}
}

// Fills buffer from the file's position onward; returns the bytes read.
async function readInto(file: FileHandle, buffer: Buffer, position: number) {
	let length = 0;
	while (length < buffer.length) {
		const { bytesRead } = await file.read(
			buffer,
			length,
			buffer.length - length,
			position + length,
		);
		if (bytesRead === 0) break;
		length += bytesRead;
	}
	return length;
}

// Appends to a state file that only grows, creating it, never through a
// symlink.
export async function appendStateFile(
	path: string,
	text: string,
): Promise<void> {
	let file: FileHandle;
	try {
		file = await open(
			path,
			constants.O_WRONLY |
				constants.O_APPEND |
				constants.O_CREAT |
				constants.O_NOFOLLOW |
				constants.O_NONBLOCK,
			0o644,
		);
	} catch (error) {
		throwIfLink(error, `Refusing to write ${path}`);
		throw error;
	}
	try {
		if (!(await file.stat()).isFile())
			throw new Error(`Refusing to write ${path}: it is not a file`);
		await file.appendFile(text);
	} finally {
		await file.close();
	}
}

// An O_NOFOLLOW open that met a symlink. FreeBSD says EMLINK where Linux
// and macOS say ELOOP.
function throwIfLink(error: unknown, refusal: string) {
	if (errorCode(error) === "ELOOP" || errorCode(error) === "EMLINK")
		throw new Error(`${refusal}: it is a symlink`);
}

// A folder DocSnap writes output into, as the user named it: not the file
// system root, the home directory or a standard folder in it, or a
// temporary root; inside the current directory unless named absolutely; a
// directory, if anything is there; and one no other user can change, below
// directories no other user can change.
export async function assertOutputFolder(dir: string): Promise<void> {
	const root = resolve(dir);
	assertSafeRoot(root, `Refusing to write into ${dir}`);
	await assertInsideCurrentDirectory(dir, root);
	if (!(await isDirectoryOrMissing(root)))
		throw new InputError(
			`Output path is not a directory: ${dir}`,
			"Choose a directory path with -o.",
		);
	await assertTrustedMutationPath(root, `Refusing untrusted folder: ${dir}`);
}

// A file DocSnap writes output to, as the user named it: inside the current
// directory unless named absolutely, one it may replace, and in a
// directory that passes the folder's trust check. The folder's rules for
// roots do not apply: a file named in the home directory is meant to be
// there. Only the file is DocSnap's, so a shared directory such as /tmp
// will do when its sticky bit keeps other users from replacing the file.
export async function assertOutputFile(file: string): Promise<void> {
	const dir = dirname(resolve(file));
	await assertInsideCurrentDirectory(file, dir);
	await assertReplaceableFile(file);
	await assertTrustedMutationPath(dir, `Refusing to write ${file}`, {
		shared: true,
	});
}

// What an output file may replace: nothing, or a file. A symlink is never
// written through or replaced, nor is a directory or a device.
export async function assertReplaceableFile(file: string): Promise<void> {
	const found = await lstat(file).catch((error: unknown) => {
		if (isNotFound(error)) return undefined;
		throw error;
	});
	if (found?.isSymbolicLink())
		throw new InputError(
			`Refusing to write through the symlink ${file}`,
			"Pass -o a path that is not a symlink.",
		);
	if (found && !found.isFile())
		throw new InputError(
			`Output path is not a file: ${file}`,
			"Pass -o a file path.",
		);
}

// A relative output path is meant to be here: one that climbs out of the
// current directory, by .. or through a symlink, is a mistake. Absolute
// paths are explicit.
async function assertInsideCurrentDirectory(path: string, resolved: string) {
	if (
		isAbsolute(path) ||
		(await realPathIsInside(await realpath(process.cwd()), resolved))
	)
		return;
	throw new InputError(
		`Refusing to write outside the current directory: ${path}`,
		"Pass an absolute path to write elsewhere.",
	);
}

async function isDirectoryOrMissing(path: string) {
	try {
		return (await stat(path)).isDirectory();
	} catch (error) {
		if (isNotFound(error)) return true;
		throw error;
	}
}

const untrustedNext =
	"Pass -o a path in a directory you own that no one else can write, such as one under your home directory.";

export async function assertTrustedMutationPath(
	dir: string,
	message: string,
	// A directory DocSnap only adds a file to, rather than one it manages.
	options: { shared?: boolean } = {},
): Promise<void> {
	const uid = process.getuid?.();
	if (uid === undefined) return;
	const resolved = resolve(dir);
	const existing = await nearestExistingPath(resolved);
	const real = await realpath(existing);
	const ownsRoot = existing === resolved && !options.shared;
	await assertTrustedAncestors(existing, uid, message, ownsRoot);
	if (real !== existing)
		await assertTrustedAncestors(real, uid, message, ownsRoot);
}

async function assertTrustedAncestors(
	path: string,
	uid: number,
	message: string,
	ownsRoot: boolean,
) {
	const root = await stat(path);
	if (
		!root.isDirectory() ||
		(root.uid !== uid && root.uid !== 0) ||
		(ownsRoot && (root.uid !== uid || (root.mode & 0o022) !== 0)) ||
		(!ownsRoot && (root.mode & 0o022) !== 0 && (root.mode & 0o1000) === 0)
	) {
		throw new InputError(
			`${message} (untrusted directory: ${path})`,
			untrustedNext,
		);
	}
	let child = resolve(path);
	for (
		let parent = dirname(child);
		;
		child = parent, parent = dirname(parent)
	) {
		const info = await stat(parent);
		if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0)) {
			throw new InputError(
				`${message} (untrusted directory: ${parent})`,
				untrustedNext,
			);
		}
		if ((info.mode & 0o022) !== 0) {
			const entry = await lstat(child);
			if ((info.mode & 0o1000) === 0 || entry.uid !== uid) {
				throw new InputError(
					`${message} (group- or world-writable directory: ${parent})`,
					untrustedNext,
				);
			}
		}
		if (parent === dirname(parent)) return;
	}
}

async function nearestExistingPath(path: string): Promise<string> {
	for (let current = path; ; current = dirname(current)) {
		try {
			await lstat(current);
			return current;
		} catch (error) {
			if (!isNotFound(error) || current === dirname(current)) throw error;
		}
	}
}

function isWindowsAbsolute(path: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

export function assertSafeRoot(dir: string, message: string): void {
	const resolved = resolve(dir);
	if (isUnsafeRoot(resolved) || isUnsafeRoot(realRoot(resolved))) {
		throw new InputError(
			message,
			"Pass -o a directory of its own, such as a new one in the current directory.",
		);
	}
}

function isUnsafeRoot(dir: string): boolean {
	const root = parse(dir).root;
	const home = resolve(homedir());
	const isProtectedHomeDir =
		dirname(dir) === home && protectedHomeDirs.has(basename(dir));
	return dir === root || dir === home || isTempRoot(dir) || isProtectedHomeDir;
}

function isTempRoot(dir: string): boolean {
	return [
		resolve(tmpdir()),
		realRoot(resolve(tmpdir())),
		resolve("/tmp"),
		realRoot(resolve("/tmp")),
		resolve("/private/tmp"),
	].includes(dir);
}

function realRoot(dir: string): string {
	const tail: string[] = [];
	let current = dir;
	for (;;) {
		try {
			const real = realpathSync.native(current);
			return tail.length ? join(real, ...tail) : real;
		} catch (error) {
			if (!isNotFound(error)) throw error;
			const next = dirname(current);
			if (next === current) return join(current, ...tail);
			tail.unshift(basename(current));
			current = next;
		}
	}
}
