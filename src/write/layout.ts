import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isNotFound } from "../core/errors.ts";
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

export async function readFolderIndex(
	root: string,
): Promise<FolderIndex | undefined> {
	let text: string;
	try {
		text = await readFile(join(root, folderIndexName), "utf8");
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = undefined;
	}
	const index = parseWith(folderIndex, parsed);
	if (!index)
		throw new Error(`${join(root, folderIndexName)} is not a DocSnap index`);
	return index;
}
