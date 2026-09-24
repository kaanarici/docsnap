import { join } from "node:path";
import { z } from "zod";
import { errorMessage, InputError } from "../core/errors.ts";
import { readStateFile } from "../core/fs-safety.ts";
import { parseWith } from "../core/json.ts";

// A folder DocSnap writes holds docsnap.json, which lists every page and the
// files it owns, the pages' files, and under .docsnap/ its own state: the
// page cache, and while a run writes, its lock, the pages staged for its
// commit, and the commit's journal.
export const folderIndexName = "docsnap.json";
export const stateDir = ".docsnap";
export const stagingDir = (root: string) => join(root, stateDir, "staging");
export const journalPath = (root: string) =>
	join(root, stateDir, "commit.json");
export const lockPath = (root: string) => join(root, stateDir, "lock");
// The largest index DocSnap reads: ten times that of a 100,000-page folder,
// whose pages take about 500 bytes each.
export const maxIndexBytes = 512 * 1024 * 1024;

const indexEntry = z.object({
	path: z.string(),
	url: z.string(),
	title: z.string().exactOptional(),
	contentHash: z.string(),
	files: z.array(z.string()),
});
export const folderIndex = z.object({
	docsnap: z.literal(1),
	seed: z.string(),
	scope: z.string(),
	pages: z.array(indexEntry),
});

export type IndexEntry = z.infer<typeof indexEntry>;
export type FolderIndex = z.infer<typeof folderIndex>;

// The folder's index, or undefined when there is none. An index DocSnap
// cannot read stops the run rather than pass for none.
export async function readFolderIndex(
	root: string,
): Promise<FolderIndex | undefined> {
	const path = join(root, folderIndexName);
	const unusable = (reason: string) =>
		new InputError(
			reason,
			`DocSnap tells its own files from others' by ${folderIndexName}. Choose an empty directory with -o, or remove ${root} and run again.`,
		);
	let bytes: Buffer | undefined;
	try {
		bytes = await readStateFile(path, maxIndexBytes);
	} catch (error) {
		throw unusable(errorMessage(error));
	}
	if (!bytes) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch {
		throw unusable(`${path} is not a DocSnap index: it is not JSON`);
	}
	const index = parseWith(folderIndex, parsed);
	if (!index) throw unusable(`${path} is not a DocSnap index`);
	return index;
}
