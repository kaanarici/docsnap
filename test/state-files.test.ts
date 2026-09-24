import { describe, expect, test } from "bun:test";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	symlink,
	truncate,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
	appendStateFile,
	readStateFile,
	readStateTail,
} from "../src/core/fs-safety.ts";
import { crawl } from "../src/crawl/crawl.ts";
import { writeFolder } from "../src/write/folder.ts";
import { folderIndexName, maxIndexBytes } from "../src/write/layout.ts";
import {
	docPage,
	linksTo,
	serve,
	streamOf,
	tempDir,
	testPage,
} from "./fixtures.ts";

const seedUrl = "https://docs.example.com/docs/";
const page = (path: string) =>
	testPage(`${seedUrl}${path}`, `# ${path}\n\n${path} documentation.`, {
		title: path,
	});

function write(dir: string, pages: ReturnType<typeof page>[]) {
	return writeFolder(dir, streamOf(pages), {
		seedUrl,
		scope: "/docs/",
		complete: async () => true,
	});
}

async function folderDir(label: string) {
	return join(await tempDir(label), "folder");
}

// A file of the given size that takes no space on disk.
async function sparseFile(path: string, bytes: number) {
	await writeFile(path, "");
	await truncate(path, bytes);
}

// Crawls a two-page site whose pages carry ETags into dir, the way the CLI
// does, and returns the crawl's summary.
async function crawlInto(dir: string, origin: string) {
	const run = crawl(`${origin}/docs/`, { render: "never" });
	const { seed, scope } = await run.discovery;
	await writeFolder(dir, run, {
		seedUrl: seed,
		scope,
		complete: async () => (await run.summary).complete,
	});
	return run.summary;
}

function site() {
	return serve((path, request) => {
		if (path === "/robots.txt")
			return new Response("User-agent: *\nAllow: /\n");
		const response =
			path === "/docs/"
				? docPage("Docs", linksTo("/docs/a"))
				: path === "/docs/a"
					? docPage("Alpha")
					: undefined;
		if (!response) return undefined;
		const etag = `"${path}"`;
		if (request.headers.get("if-none-match") === etag)
			return new Response(null, { status: 304, headers: { etag } });
		response.headers.set("etag", etag);
		return response;
	});
}

describe("reading a state file", () => {
	test("reads a regular file, and refuses a symlink, a non-file, or a file over the limit", async () => {
		const root = await tempDir("state-file");
		const file = join(root, "state.json");
		await writeFile(file, "{}");
		expect((await readStateFile(file, 2))?.toString()).toBe("{}");
		expect(await readStateFile(join(root, "missing"), 2)).toBeUndefined();
		await expect(readStateFile(file, 1)).rejects.toThrow("larger than 1 bytes");
		await symlink(file, join(root, "link"));
		await expect(readStateFile(join(root, "link"), 2)).rejects.toThrow(
			"is a symlink",
		);
		await expect(readStateFile(root, 2)).rejects.toThrow("is not a file");
		// A plain read of a FIFO would wait for a writer forever.
		await Bun.$`mkfifo ${join(root, "fifo")}`;
		await expect(readStateFile(join(root, "fifo"), 2)).rejects.toThrow(
			"is not a file",
		);
	});

	test("a log is appended to, and read from its end, never through a symlink", async () => {
		const root = await tempDir("state-log");
		const log = join(root, "runs.jsonl");
		await appendStateFile(log, "first\n");
		await appendStateFile(log, "second\n");
		expect((await readStateTail(log, 1024))?.toString()).toBe(
			"first\nsecond\n",
		);
		expect((await readStateTail(log, 7))?.toString()).toBe("second\n");
		expect(await readStateTail(join(root, "missing"), 7)).toBeUndefined();
		const elsewhere = join(root, "elsewhere");
		await writeFile(elsewhere, "");
		await symlink(elsewhere, join(root, "link.jsonl"));
		await expect(
			appendStateFile(join(root, "link.jsonl"), "run\n"),
		).rejects.toThrow("is a symlink");
		await expect(readStateTail(join(root, "link.jsonl"), 7)).rejects.toThrow(
			"is a symlink",
		);
		expect(await readFile(elsewhere, "utf8")).toBe("");
	});
});

describe("a folder's own state files", () => {
	test("a docsnap.json that is a symlink or too large is refused, not followed or read", async () => {
		const dir = await folderDir("state-index");
		await write(dir, [page("guide")]);
		const index = join(dir, folderIndexName);
		const outside = join(await tempDir("state-index-outside"), "index.json");
		await rename(index, outside);
		const linked = await readFile(outside, "utf8");
		await symlink(outside, index);
		await expect(write(dir, [page("guide"), page("new")])).rejects.toThrow(
			`Refusing to read ${index}: it is a symlink`,
		);
		expect(await readFile(outside, "utf8")).toBe(linked);
		expect(await readdir(dir)).not.toContain("new.md");
		await unlink(index);
		await sparseFile(index, maxIndexBytes + 1);
		await expect(write(dir, [page("guide")])).rejects.toThrow(
			`Refusing to read ${index}: it is larger than 512 MB`,
		);
	});

	test("a journal that is a symlink or too large is refused, and the staged files stay", async () => {
		const dir = await folderDir("state-journal");
		await write(dir, [page("guide"), page("old")]);
		// A journal elsewhere that would remove a page.
		const index = JSON.parse(
			await readFile(join(dir, folderIndexName), "utf8"),
		);
		const outside = join(await tempDir("state-journal-outside"), "commit.json");
		await writeFile(
			outside,
			JSON.stringify({
				index: { ...index, pages: index.pages.slice(0, 1) },
				files: [],
				removals: ["old.md"],
			}),
		);
		const journal = join(dir, ".docsnap", "commit.json");
		const staged = join(dir, ".docsnap", "staging", "staged.md");
		await mkdir(join(dir, ".docsnap", "staging"), { recursive: true });
		await writeFile(staged, "staged");
		await symlink(outside, journal);
		await expect(write(dir, [page("guide")])).rejects.toThrow(
			`Refusing to read ${journal}: it is a symlink`,
		);
		expect(await readFile(join(dir, "old.md"), "utf8")).toContain("old");
		expect(await readFile(staged, "utf8")).toBe("staged");
		await unlink(journal);
		await sparseFile(journal, 2 * maxIndexBytes + 1);
		await expect(write(dir, [page("guide")])).rejects.toThrow(
			`Refusing to read ${journal}: it is larger than 1024 MB`,
		);
		expect(await readFile(staged, "utf8")).toBe("staged");
	});

	test("a page cache index or record that is a symlink is not reused, and is replaced", async () => {
		const { origin } = site();
		const dir = await folderDir("state-cache");
		const outside = await tempDir("state-cache-outside");
		expect(await crawlInto(dir, origin)).toMatchObject({ pages: 2, reused: 0 });
		expect(await crawlInto(dir, origin)).toMatchObject({ pages: 2, reused: 2 });
		const index = join(dir, ".docsnap", "cache.json");
		await rename(index, join(outside, "cache.json"));
		const linked = await readFile(join(outside, "cache.json"), "utf8");
		await symlink(join(outside, "cache.json"), index);
		expect(await crawlInto(dir, origin)).toMatchObject({ pages: 2, reused: 0 });
		expect((await lstat(index)).isFile()).toBe(true);
		expect(await readFile(join(outside, "cache.json"), "utf8")).toBe(linked);
		// Each record, moved out and linked back.
		const records = join(dir, ".docsnap", "cache");
		for (const name of await readdir(records)) {
			await rename(join(records, name), join(outside, name));
			await symlink(join(outside, name), join(records, name));
		}
		expect(await crawlInto(dir, origin)).toMatchObject({ pages: 2, reused: 0 });
		for (const name of await readdir(records))
			expect((await lstat(join(records, name))).isFile()).toBe(true);
		expect(await crawlInto(dir, origin)).toMatchObject({ pages: 2, reused: 2 });
	});
});
