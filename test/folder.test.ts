import { describe, expect, test } from "bun:test";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { InputError } from "../src/core/errors.ts";
import {
	assertSafeRoot,
	resolveSafeRelativePath,
} from "../src/core/fs-safety.ts";
import type { ReadResult } from "../src/core/types.ts";
import {
	type FolderOptions,
	folderIndexName,
	readFolderIndex,
	writeFolder,
} from "../src/write/folder.ts";
import { streamOf, tempDir, testPage } from "./fixtures.ts";

const seedUrl = "https://docs.example.com/docs/";
const sorted = (...names: string[]) => names.sort();
const page = (path: string, body = `${path} documentation.`) =>
	testPage(`https://docs.example.com/docs/${path}`, `# ${path}\n\n${body}`, {
		title: path,
	});

async function folderDir(label: string) {
	return join(await tempDir(label), "folder");
}

function write(
	dir: string,
	pages: readonly ReadResult[],
	options: Partial<Omit<FolderOptions, "complete">> & {
		complete?: boolean;
	} = {},
) {
	const { complete = true, ...rest } = options;
	return writeFolder(dir, streamOf(pages), {
		seedUrl,
		scope: "/docs/",
		complete: async () => complete,
		...rest,
	});
}

// Every file under the folder, as sorted relative paths.
async function files(dir: string) {
	return (await readdir(dir, { recursive: true, withFileTypes: true }))
		.filter((entry) => !entry.isDirectory())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
}

describe("folder writer", () => {
	test("writes one file per page and format plus an index of what it owns", async () => {
		const dir = await folderDir("folder-write");
		const guide = page("guide");
		const nested = page("api/client");
		const summary = await write(dir, [guide, nested], {
			formats: ["markdown", "json"],
		});
		expect(summary).toEqual({
			dir,
			pages: 2,
			written: 4,
			unchanged: 0,
			removed: 0,
			kept: 0,
			complete: true,
		});
		expect(await files(dir)).toEqual(
			sorted(
				"api/client.json",
				"api/client.md",
				folderIndexName,
				"guide.json",
				"guide.md",
			),
		);
		expect(await readFolderIndex(dir)).toEqual({
			docsnap: 1,
			seed: seedUrl,
			scope: "/docs/",
			pages: [
				{
					path: "api/client",
					url: nested.finalUrl,
					title: "api/client",
					contentHash: nested.contentHash,
					files: ["api/client.md", "api/client.json"],
				},
				{
					path: "guide",
					url: guide.finalUrl,
					title: "guide",
					contentHash: guide.contentHash,
					files: ["guide.md", "guide.json"],
				},
			],
		});
		expect(
			JSON.parse(await readFile(join(dir, "guide.json"), "utf8")),
		).toMatchObject({
			url: guide.url,
			markdown: guide.markdown,
		});
	});

	test("frontmatter names the page and its source, never the capture time", async () => {
		const dir = await folderDir("folder-frontmatter");
		await write(dir, [
			page("guide"),
			{
				...page("recovered"),
				sourceUrl: "https://docs.example.com/docs/recovered.md",
			},
		]);
		expect(await readFile(join(dir, "guide.md"), "utf8")).toBe(
			'---\ntitle: "guide"\nurl: "https://docs.example.com/docs/guide"\n---\n\n# guide\n\nguide documentation.\n',
		);
		const recovered = await readFile(join(dir, "recovered.md"), "utf8");
		expect(recovered).toContain(
			'source_url: "https://docs.example.com/docs/recovered.md"',
		);
		for (const text of [
			recovered,
			await readFile(join(dir, "guide.md"), "utf8"),
		]) {
			expect(text).not.toContain("2026-01-01");
			expect(text).not.toContain("hash");
		}
	});

	test("rerunning unchanged pages rewrites nothing", async () => {
		const dir = await folderDir("folder-unchanged");
		const pages = [page("guide"), page("api/client")];
		await write(dir, pages, { formats: ["markdown", "text"] });
		const before = await Promise.all(
			(await files(dir)).map(async (file) => [
				file,
				(await stat(join(dir, file))).ino,
			]),
		);
		// A later capture time alone is not a change.
		const again = pages.map((item) => ({
			...item,
			fetchedAt: "2026-02-01T00:00:00.000Z",
		}));
		expect(
			await write(dir, again, { formats: ["markdown", "text"] }),
		).toMatchObject({
			pages: 2,
			written: 0,
			unchanged: 4,
		});
		const after = await Promise.all(
			(await files(dir)).map(async (file) => [
				file,
				(await stat(join(dir, file))).ino,
			]),
		);
		expect(after).toEqual(before);
	});

	test("replaces a changed page in place and leaves no temporary files", async () => {
		const dir = await folderDir("folder-changed");
		await write(dir, [page("guide"), page("other")]);
		const summary = await write(dir, [
			page("guide", "Updated guide content."),
			page("other"),
		]);
		expect(summary).toMatchObject({ written: 1, unchanged: 1 });
		expect(await readFile(join(dir, "guide.md"), "utf8")).toContain(
			"Updated guide content.",
		);
		expect(await files(dir)).toEqual(
			sorted(folderIndexName, "guide.md", "other.md"),
		);
	});

	test("a complete crawl removes the pages it no longer found", async () => {
		const dir = await folderDir("folder-remove");
		await write(dir, [page("guide"), page("old/deep/page"), page("kept")]);
		const summary = await write(dir, [page("guide"), page("kept")]);
		expect(summary).toMatchObject({
			pages: 2,
			removed: 1,
			kept: 0,
			complete: true,
		});
		expect(await files(dir)).toEqual(
			sorted(folderIndexName, "guide.md", "kept.md"),
		);
		// Directories the removed page leaves empty go with it.
		expect(await readdir(dir)).not.toContain("old");
		expect(
			(await readFolderIndex(dir))?.pages.map((entry) => entry.path),
		).toEqual(["guide", "kept"]);
	});

	test("an incomplete crawl keeps every page from earlier runs", async () => {
		const dir = await folderDir("folder-incomplete");
		await write(dir, [page("guide"), page("a"), page("b")]);
		const index = await readFile(join(dir, folderIndexName), "utf8");
		const summary = await write(dir, [page("guide")], { complete: false });
		expect(summary).toMatchObject({
			pages: 1,
			removed: 0,
			kept: 2,
			complete: false,
		});
		expect(await files(dir)).toEqual(
			sorted(folderIndexName, "a.md", "b.md", "guide.md"),
		);
		expect(await readFile(join(dir, folderIndexName), "utf8")).toBe(index);
	});

	test("a run that read no pages keeps everything, even when it calls itself complete", async () => {
		const dir = await folderDir("folder-empty-run");
		await write(dir, [page("guide"), page("a")]);
		const failure: ReadResult = {
			ok: false,
			url: `${seedUrl}guide`,
			finalUrl: `${seedUrl}guide`,
			status: 503,
			source: "seed",
			redirects: [],
			fetchedAt: "2026-01-01T00:00:00.000Z",
			error: "HTTP 503",
			failureKind: "http",
			contentTrust: "unverified_web",
		};
		const summary = await write(dir, [failure], { complete: true });
		expect(summary).toMatchObject({
			pages: 0,
			removed: 0,
			kept: 2,
			complete: false,
		});
		expect(await files(dir)).toEqual(
			sorted(folderIndexName, "a.md", "guide.md"),
		);
	});

	test("asks whether the crawl was complete only after every page is written", async () => {
		const dir = await folderDir("folder-complete-order");
		const events: string[] = [];
		async function* pages(): AsyncGenerator<ReadResult> {
			events.push("page");
			yield page("guide");
			events.push("end");
		}
		await writeFolder(dir, pages(), {
			seedUrl,
			scope: "/docs/",
			complete: async () => {
				events.push("complete");
				return true;
			},
		});
		expect(events).toEqual(["page", "end", "complete"]);
	});

	test("drops formats a run no longer writes, and never touches files it did not write", async () => {
		const dir = await folderDir("folder-formats");
		await write(dir, [page("guide"), page("old")], {
			formats: ["markdown", "json"],
		});
		await writeFile(join(dir, "notes.txt"), "my notes");
		await mkdir(join(dir, "mine"));
		await writeFile(join(dir, "mine", "old.md"), "not DocSnap's");
		await write(dir, [page("guide")], { formats: ["markdown"] });
		expect(await files(dir)).toEqual(
			sorted(folderIndexName, "guide.md", "mine/old.md", "notes.txt"),
		);
	});

	test("skips formats a page does not have", async () => {
		const dir = await folderDir("folder-missing-formats");
		const summary = await write(dir, [page("guide")], {
			formats: ["markdown", "tables", "screenshot"],
		});
		expect(summary).toMatchObject({ written: 1 });
		expect((await readFolderIndex(dir))?.pages[0]?.files).toEqual(["guide.md"]);
	});

	test("keeps both pages when two URLs map to one path", async () => {
		const dir = await folderDir("folder-collision");
		const plain = page("guide");
		const html = testPage(
			"https://docs.example.com/docs/guide.html",
			"# HTML guide",
			{
				title: "HTML guide",
			},
		);
		expect(await write(dir, [plain, html])).toMatchObject({
			pages: 2,
			written: 2,
		});
		const index = await readFolderIndex(dir);
		expect(index?.pages.map((entry) => entry.url).sort()).toEqual([
			plain.url,
			html.url,
		]);
		expect(await files(dir)).toHaveLength(3);
	});

	test("never stores a signed URL's secret, in any format", async () => {
		const dir = await folderDir("folder-signed");
		const signed = "https://docs.example.com/docs/guide?token=s3cr3t-value";
		const guide = testPage(signed, "# Guide\n\nSigned download instructions.", {
			canonicalUrl: signed,
			sourceUrl:
				"https://docs.example.com/docs/guide.md?X-Amz-Signature=s3cr3t-value",
			links: ["https://docs.example.com/file?X-Amz-Signature=s3cr3t-value"],
			images: [
				{ url: "https://docs.example.com/i.png?sig=s3cr3t-value", alt: "" },
			],
			aliases: [signed],
		});
		await writeFolder(dir, streamOf([guide]), {
			seedUrl: signed,
			scope: "/docs/",
			formats: ["markdown", "json", "html", "links", "images", "text"],
			complete: async () => true,
		});
		const written = await files(dir);
		expect(written).toHaveLength(7);
		for (const file of written)
			expect(await readFile(join(dir, file), "utf8")).not.toContain("s3cr3t");
		expect((await readFolderIndex(dir))?.pages[0]?.url).toBe(
			"https://docs.example.com/docs/guide?token=REDACTED",
		);
	});

	test("an interrupted run removes nothing and indexes what it rewrote", async () => {
		const dir = await folderDir("folder-interrupted");
		await write(dir, [page("guide"), page("a")]);
		const before = await readFolderIndex(dir);
		const rewritten = page("guide", "Half of a new run.");
		async function* failing(): AsyncGenerator<ReadResult> {
			yield rewritten;
			throw new Error("crawl failed");
		}
		await expect(
			writeFolder(dir, failing(), {
				seedUrl,
				scope: "/docs/",
				complete: async () => true,
			}),
		).rejects.toThrow("crawl failed");
		expect(await files(dir)).toEqual(
			sorted(folderIndexName, "a.md", "guide.md"),
		);
		const after = await readFolderIndex(dir);
		// The index describes the files on disk: the rewritten page's new
		// content, and the page this run never reached as it was.
		expect(after?.pages.find((entry) => entry.path === "a")).toEqual(
			before?.pages.find((entry) => entry.path === "a"),
		);
		expect(
			after?.pages.find((entry) => entry.path === "guide")?.contentHash,
		).toBe(rewritten.ok ? rewritten.contentHash : "");
	});

	test("a cancelled first run leaves a folder the next run can write into", async () => {
		const dir = await folderDir("folder-cancelled");
		async function* cancelled(): AsyncGenerator<ReadResult> {
			yield page("guide");
			throw new Error("cancelled");
		}
		await expect(
			writeFolder(dir, cancelled(), {
				seedUrl,
				scope: "/docs/",
				complete: async () => true,
			}),
		).rejects.toThrow("cancelled");
		expect(
			(await readFolderIndex(dir))?.pages.map((entry) => entry.files),
		).toEqual([["guide.md"]]);
		await write(dir, [page("guide"), page("a")]);
		expect(await files(dir)).toEqual(
			sorted(folderIndexName, "a.md", "guide.md"),
		);
	});
});

describe("folder safety", () => {
	test.each(["/", homedir(), tmpdir(), join(homedir(), "Documents")])(
		"refuses the unsafe root %s",
		async (root) => {
			expect(() => assertSafeRoot(root, "unsafe")).toThrow("unsafe");
			await expect(write(root, [page("guide")])).rejects.toThrow(
				"Refusing to write into",
			);
		},
	);

	test("accepts a fresh nested folder beneath home", () => {
		expect(() =>
			assertSafeRoot(
				join(homedir(), ".docsnap-test-uncreated", "folder"),
				"unsafe",
			),
		).not.toThrow();
	});

	test("refuses a non-empty folder DocSnap did not write", async () => {
		const dir = await folderDir("folder-foreign");
		await mkdir(dir);
		await writeFile(join(dir, "keep.txt"), "unrelated data");
		const error = await write(dir, [page("guide")]).catch((caught) => caught);
		expect(error).toBeInstanceOf(InputError);
		expect(error.message).toContain(
			`is not empty and has no ${folderIndexName}`,
		);
		expect(await readdir(dir)).toEqual(["keep.txt"]);
	});

	test("treats a folder holding only .DS_Store as empty", async () => {
		const dir = await folderDir("folder-ds-store");
		await mkdir(dir);
		await writeFile(join(dir, ".DS_Store"), "");
		expect(await write(dir, [page("guide")])).toMatchObject({ pages: 1 });
	});

	test("refuses a docsnap.json that is not a DocSnap index", async () => {
		const dir = await folderDir("folder-bad-index");
		await write(dir, [page("guide")]);
		await writeFile(join(dir, folderIndexName), '{"docsnap": 2}');
		await expect(write(dir, [page("other")])).rejects.toThrow(
			"is not a DocSnap index",
		);
		expect(await files(dir)).toEqual(sorted(folderIndexName, "guide.md"));
	});

	test("refuses an output path that is a file", async () => {
		const file = join(await tempDir("folder-file"), "folder");
		await writeFile(file, "not a directory");
		const error = await write(file, [page("guide")]).catch((caught) => caught);
		expect(error).toBeInstanceOf(InputError);
		expect(error.message).toBe(`Output path is not a directory: ${file}`);
		expect(await readFile(file, "utf8")).toBe("not a directory");
	});

	test("refuses a relative folder that escapes the current directory", async () => {
		const parent = await tempDir("folder-relative");
		const escaped = `../${basename(parent)}-escaped`;
		await expect(write(escaped, [page("guide")])).rejects.toThrow(
			"outside the current directory",
		);
		await expect(stat(join(process.cwd(), escaped))).rejects.toThrow();
	});

	test("refuses a folder beneath a directory other users can write", async () => {
		const root = await tempDir("folder-shared");
		expect(await write(join(root, "private"), [page("guide")])).toMatchObject({
			pages: 1,
		});
		const shared = join(root, "shared");
		await mkdir(shared, { mode: 0o777 });
		await chmod(shared, 0o777);
		await expect(
			write(join(shared, "folder"), [page("guide")]),
		).rejects.toThrow("Refusing untrusted folder");
		expect(await readdir(shared)).toEqual([]);
		const open = join(root, "open");
		await mkdir(open, { mode: 0o777 });
		await chmod(open, 0o777);
		await expect(write(open, [page("guide")])).rejects.toThrow(
			"Refusing untrusted folder",
		);
	});

	test.each([
		"../escape.md",
		"/tmp/escape.md",
		"C:\\escape.md",
		"..\\escape.md",
	])("never resolves the unsafe relative path %s", async (path) => {
		const root = await tempDir("relative-path");
		expect(resolveSafeRelativePath(root, path)).toBeUndefined();
	});

	test("refuses to write through a symlinked directory", async () => {
		const dir = await folderDir("folder-write-link");
		const outside = await tempDir("folder-write-outside");
		await write(dir, [page("guide")]);
		await symlink(outside, join(dir, "linked"));
		await expect(write(dir, [page("linked/page")])).rejects.toThrow(
			"Refusing to write through",
		);
		expect(await readdir(outside)).toEqual([]);
	});

	test("refuses to replace a symlink at a page's path", async () => {
		const dir = await folderDir("folder-replace-link");
		const outside = await tempDir("folder-replace-outside");
		await write(dir, [page("other")]);
		await writeFile(join(outside, "target.md"), "keep");
		await symlink(join(outside, "target.md"), join(dir, "guide.md"));
		await expect(write(dir, [page("guide")])).rejects.toThrow(
			"Refusing to replace a non-file",
		);
		expect(await readFile(join(outside, "target.md"), "utf8")).toBe("keep");
	});

	test("never deletes through a symlinked directory", async () => {
		const dir = await folderDir("folder-delete-link");
		const outside = await tempDir("folder-delete-outside");
		await write(dir, [page("guide"), page("linked/keep")]);
		// Someone replaces a page directory with a link to files DocSnap does
		// not own.
		await Bun.$`rm -r ${join(dir, "linked")}`.quiet();
		await writeFile(join(outside, "keep.md"), "keep");
		await symlink(outside, join(dir, "linked"));
		await expect(write(dir, [page("guide")])).rejects.toThrow(
			"Refusing to remove",
		);
		expect(await readFile(join(outside, "keep.md"), "utf8")).toBe("keep");
	});

	test("never deletes a symlink's target or a path outside the folder", async () => {
		const dir = await folderDir("folder-delete-target");
		const outside = await tempDir("folder-delete-target-outside");
		await write(dir, [page("guide"), page("stale")]);
		await Bun.$`rm ${join(dir, "stale.md")}`.quiet();
		await writeFile(join(dir, "keep.md"), "keep");
		await symlink("keep.md", join(dir, "stale.md"));
		await writeFile(join(outside, "victim.md"), "victim");
		// An index can name any path; entries that leave the folder are ignored.
		const index = JSON.parse(
			await readFile(join(dir, folderIndexName), "utf8"),
		);
		index.pages.push({
			path: "escape",
			url: `${seedUrl}escape`,
			contentHash: "x",
			files: [join(outside, "victim.md"), `../${basename(outside)}/victim.md`],
		});
		await writeFile(join(dir, folderIndexName), JSON.stringify(index));
		expect(await write(dir, [page("guide")])).toMatchObject({ removed: 2 });
		expect(await readFile(join(dir, "keep.md"), "utf8")).toBe("keep");
		expect(await readFile(join(outside, "victim.md"), "utf8")).toBe("victim");
	});
});
