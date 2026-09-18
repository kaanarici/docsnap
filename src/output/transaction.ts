import { lstat, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
	assertRealPathInside,
	assertTrustedMutationPath,
	isInsideOrSame,
} from "../core/fs-safety.ts";
import { readBoundedCorpusFile } from "./read.ts";

const schema = z.object({
	version: z.literal(1),
	root: z.string(),
	kind: z.enum(["files", "directory"]),
	phase: z.enum(["prepared", "committed", "rolled_back"]),
	moves: z.array(z.object({ from: z.string(), to: z.string() })).max(10_000),
});
type Transaction = z.infer<typeof schema>;
export type Move = Transaction["moves"][number];
const maxJournalBytes = 16 * 1024 * 1024;

export function transactionPath(root: string) {
	return join(dirname(resolve(root)), `.${basename(root)}.docsnap-commit.json`);
}

// The journal is written before the first rename. Each rename and its inverse
// can be resumed after process termination, including during rollback itself.
export async function commitMoves(
	root: string,
	kind: Transaction["kind"],
	moves: Move[],
) {
	const transaction: Transaction = {
		version: 1,
		root: resolve(root),
		kind,
		phase: "prepared",
		moves,
	};
	await assertTrustedMutationPath(
		dirname(resolve(root)),
		"Refusing untrusted output commit path",
	);
	await save(transaction);
	try {
		for (const move of moves) {
			for (const parent of new Set([dirname(move.from), dirname(move.to)])) {
				await assertTrustedMutationPath(
					parent,
					"Refusing untrusted output commit path",
				);
				if (kind === "files")
					await assertRealPathInside(
						await realpath(root),
						parent,
						"Unsafe output parent",
					);
			}
			await rename(move.from, move.to);
		}
		transaction.phase = "committed";
		await save(transaction);
	} catch (error) {
		transaction.phase = "prepared";
		await finish(transaction);
		throw error;
	}
	await finish(transaction);
}

export async function recoverOutput(root: string) {
	const journal = transactionPath(root);
	if (!(await exists(journal))) {
		await discardNext(journal);
		return;
	}
	const text = await readBoundedCorpusFile(
		dirname(journal),
		basename(journal),
		maxJournalBytes,
	);
	const transaction = schema.parse(JSON.parse(text));
	await validate(transaction, root);
	await finish(transaction);
}

async function validate(transaction: Transaction, root: string) {
	root = resolve(root);
	if (transaction.root !== root)
		throw new Error("Interrupted output belongs to a different directory");
	await assertTrustedMutationPath(
		dirname(root),
		"Refusing untrusted output recovery path",
	);
	for (const { from, to } of transaction.moves) {
		for (const path of [from, to]) {
			const allowed =
				transaction.kind === "files"
					? path !== root && isInsideOrSame(root, path)
					: dirname(path) === dirname(root) &&
						(path === root || ownedTemporary(path, root, "directory"));
			if (!allowed || resolve(path) !== path)
				throw new Error("Unsafe interrupted output path");
			await assertTrustedMutationPath(
				dirname(path),
				"Refusing untrusted output recovery path",
			);
			if (transaction.kind === "files")
				await assertRealPathInside(
					await realpath(root),
					dirname(path),
					"Unsafe interrupted output parent",
				);
		}
		if (
			!ownedTemporary(from, root, transaction.kind) &&
			!ownedTemporary(to, root, transaction.kind)
		) {
			throw new Error("Interrupted output move has no staging path");
		}
	}
}

function ownedTemporary(path: string, root: string, kind: Transaction["kind"]) {
	const uuid = "[0-9a-f]{8}-[0-9a-f-]{27}";
	if (kind === "files")
		return new RegExp(`\\.\\d+\\.${uuid}\\.(?:tmp|backup)$`).test(path);
	const name = basename(path);
	return (
		(name.startsWith(`.${basename(root)}.docsnap-stage-`) &&
			new RegExp(`-\\d+-${uuid}$`).test(name)) ||
		(path.startsWith(`${root}.backup-`) &&
			new RegExp(`-\\d+-${uuid}$`).test(name))
	);
}

async function save(transaction: Transaction) {
	const text = `${JSON.stringify(transaction)}\n`;
	// Leave room for the longer rollback phase before any output is moved.
	const limit =
		transaction.phase === "prepared" ? maxJournalBytes - 32 : maxJournalBytes;
	if (Buffer.byteLength(text) > limit)
		throw new Error("Output commit journal exceeds its recovery limit");
	const journal = transactionPath(transaction.root);
	const temp = `${journal}.next`;
	await discardNext(journal);
	await writeFile(temp, text, {
		flag: "wx",
		mode: 0o600,
	});
	await rename(temp, journal);
}

async function finish(transaction: Transaction) {
	if (transaction.phase === "prepared") {
		for (const move of [...transaction.moves].reverse()) {
			if ((await exists(move.to)) && !(await exists(move.from)))
				await rename(move.to, move.from);
		}
		transaction.phase = "rolled_back";
		await save(transaction);
	}
	const garbage = new Set(
		transaction.moves
			.flatMap((move) => [move.from, move.to])
			.filter((path) =>
				ownedTemporary(path, transaction.root, transaction.kind),
			),
	);
	for (const path of garbage)
		await rm(path, {
			force: true,
			recursive: transaction.kind === "directory",
		});
	await rm(`${transactionPath(transaction.root)}.next`, { force: true });
	await rm(transactionPath(transaction.root), { force: true });
}

async function exists(path: string) {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return false;
		throw error;
	}
}

async function discardNext(journal: string) {
	const path = `${journal}.next`;
	if (!(await exists(path))) return;
	const info = await lstat(path);
	if (!info.isFile() || info.size > maxJournalBytes)
		throw new Error("Invalid pending output journal");
	await rm(path, { force: true });
}
