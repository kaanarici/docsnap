import { describe, expect, spyOn, test } from "bun:test";
import { fstatSync, statSync } from "node:fs";
import {
	chmod,
	type FileHandle,
	mkdir,
	open,
	readdir,
	readFile,
	rm,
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
import { shortHash } from "../src/core/hash.ts";
import type { ReadResult } from "../src/core/types.ts";
import { type CommitPlan, commitSteps } from "../src/write/commit.ts";
import { type FolderOptions, writeFolder } from "../src/write/folder.ts";
import { folderIndexName, readFolderIndex } from "../src/write/layout.ts";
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
	return writeFolder(dir, () => streamOf(pages), {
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

// Every file under the folder, by its relative path, with its text.
async function contents(dir: string) {
	const texts: Record<string, string> = {};
	for (const file of await files(dir))
		texts[file] = await readFile(join(dir, file), "utf8");
	return texts;
}

// Each page's path in the folder's index, by its URL.
async function pathsByUrl(dir: string) {
	return Object.fromEntries(
		(await readFolderIndex(dir))?.pages.map((entry) => [
			entry.url,
			entry.path,
		]) ?? [],
	);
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
			added: ["api/client", "guide"],
			changed: [],
			removed: [],
			unchanged: 0,
			moved: [],
			kept: [],
			unlinked: [],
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
			added: [],
			changed: [],
			unchanged: 2,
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
		expect(summary).toMatchObject({
			added: [],
			changed: ["guide"],
			unchanged: 1,
		});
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
			removed: ["old/deep/page"],
			moved: [],
			kept: [],
			unlinked: [],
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
			removed: [],
			kept: ["a", "b"],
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
			removed: [],
			kept: ["a", "guide"],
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
		await writeFolder(dir, pages, {
			seedUrl,
			scope: "/docs/",
			complete: async () => {
				events.push("complete");
				return true;
			},
		});
		expect(events).toEqual(["page", "end", "complete"]);
	});

	test("asks for the pages once, when the folder is ready for them", async () => {
		const dir = await folderDir("folder-pages-asked");
		await write(dir, [page("guide")]);
		let asked = 0;
		const pages = () => {
			asked++;
			return streamOf([page("guide")]);
		};
		const options = { scope: "/docs/", complete: async () => true };
		// A folder refused for another site's crawl reads no page.
		await expect(
			writeFolder(dir, pages, {
				...options,
				seedUrl: "https://other.example.com/docs/",
			}),
		).rejects.toThrow("holds a crawl of");
		expect(asked).toBe(0);
		expect(
			await writeFolder(dir, pages, { ...options, seedUrl }),
		).toMatchObject({ pages: 1, unchanged: 1 });
		expect(asked).toBe(1);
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
		expect(summary).toMatchObject({ added: ["guide"] });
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
			added: ["guide", `guide-${shortHash(html.finalUrl)}`],
		});
		const index = await readFolderIndex(dir);
		expect(index?.pages.map((entry) => entry.url).sort()).toEqual([
			plain.url,
			html.url,
		]);
		expect(await files(dir)).toHaveLength(3);
	});

	test("settles a path several URLs map to by URL, never by which arrived first", async () => {
		const plain = page("guide");
		const html = testPage(`${seedUrl}guide.html`, "# HTML guide");
		const slash = testPage(`${seedUrl}guide/`, "# Guide index");
		// The first URL by code point takes the plain path.
		const expected = {
			[plain.url]: "guide",
			[html.url]: `guide-${shortHash(html.url)}`,
			[slash.url]: `guide-${shortHash(slash.url)}`,
		};
		const orders = [
			[plain, html, slash],
			[plain, slash, html],
			[html, plain, slash],
			[html, slash, plain],
			[slash, plain, html],
			[slash, html, plain],
		];
		for (const order of orders) {
			const dir = await folderDir("folder-collision-order");
			await write(dir, order);
			expect(await pathsByUrl(dir)).toEqual(expected);
			// A rerun whose pages arrive in another order changes nothing.
			expect(await write(dir, [...order].reverse())).toMatchObject({
				added: [],
				changed: [],
				removed: [],
				unchanged: 3,
			});
			expect(await pathsByUrl(dir)).toEqual(expected);
		}
	});

	test("a page keeps its path when a URL that sorts first joins it", async () => {
		const dir = await folderDir("folder-collision-kept");
		const plain = page("guide");
		const html = testPage(`${seedUrl}guide.html`, "# HTML guide");
		await write(dir, [html]);
		expect(await write(dir, [plain, html])).toMatchObject({
			added: [`guide-${shortHash(plain.url)}`],
			changed: [],
			unchanged: 1,
		});
		expect(await readFile(join(dir, "guide.md"), "utf8")).toContain(
			"# HTML guide",
		);
	});

	test("no page takes the name of the folder's index", async () => {
		const dir = await folderDir("folder-index-name");
		const named = page("docsnap");
		const path = `docsnap-${shortHash(named.url)}`;
		expect(
			await write(dir, [named, page("guide")], {
				formats: ["markdown", "json"],
			}),
		).toMatchObject({ added: [path, "guide"] });
		expect(await readFolderIndex(dir)).toMatchObject({
			pages: [{ path, files: [`${path}.md`, `${path}.json`] }, {}],
		});
		expect(
			JSON.parse(await readFile(join(dir, `${path}.json`), "utf8")),
		).toMatchObject({ url: named.url });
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
			writeFolder(dir, failing, {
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
			writeFolder(dir, cancelled, {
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

describe("folder commits", () => {
	test("links between pages point at their Markdown files; others stay absolute", async () => {
		const dir = await folderDir("folder-links");
		const guide = testPage(
			"https://docs.example.com/docs/guide",
			"# Guide\n\nSee [the client](https://docs.example.com/docs/api/client#setup), [this part](https://docs.example.com/docs/guide#top), [elsewhere](https://example.org/x), and ![a chart](https://docs.example.com/docs/api/client).",
			{ title: "Guide" },
		);
		const client = testPage(
			"https://docs.example.com/docs/api/client",
			"# Client\n\nBack to [the guide](https://docs.example.com/docs/guide).",
			{ title: "Client" },
		);
		await write(dir, [guide, client]);
		const guideFile = await readFile(join(dir, "guide.md"), "utf8");
		expect(guideFile).toContain("[the client](api/client.md#setup)");
		expect(guideFile).toContain("[this part](#top)");
		expect(guideFile).toContain("[elsewhere](https://example.org/x)");
		// Images are not pages.
		expect(guideFile).toContain(
			"![a chart](https://docs.example.com/docs/api/client)",
		);
		expect(await readFile(join(dir, "api/client.md"), "utf8")).toContain(
			"[the guide](../guide.md)",
		);
	});

	test("a first run that reads nothing leaves no folder behind", async () => {
		const dir = await folderDir("folder-nothing");
		const summary = await write(dir, []);
		expect(summary).toMatchObject({ pages: 0, added: [] });
		expect(await stat(dir).catch(() => undefined)).toBeUndefined();
	});

	test("a second run into the same folder is refused while the first runs", async () => {
		const dir = await folderDir("folder-busy");
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		// The folder asks for its pages only once it holds the lock.
		const locked = Promise.withResolvers<void>();
		async function* slow(): AsyncGenerator<ReadResult> {
			locked.resolve();
			yield page("guide");
			await held;
		}
		const first = writeFolder(dir, slow, {
			seedUrl,
			scope: "/docs/",
			complete: async () => true,
		});
		await locked.promise;
		await expect(write(dir, [page("a")])).rejects.toThrow(
			"is in use by another DocSnap run",
		);
		release();
		expect(await first).toMatchObject({ pages: 1 });
		expect(await files(dir)).toEqual(sorted(folderIndexName, "guide.md"));
	});

	test("takes over the lock of a run that died", async () => {
		const dir = await folderDir("folder-dead-lock");
		await mkdir(join(dir, ".docsnap", "lock"), { recursive: true });
		// No process has this pid.
		await writeFile(join(dir, ".docsnap", "lock", "owner"), "2147483646 x\n");
		expect(await write(dir, [page("guide")])).toMatchObject({ pages: 1 });
		expect(await files(dir)).toEqual(sorted(folderIndexName, "guide.md"));
	});

	test("a run killed while reading leaves nothing the next run commits", async () => {
		const dir = await folderDir("folder-killed-staging");
		// What a killed first run leaves: staged pages, no journal.
		await mkdir(join(dir, ".docsnap", "staging"), { recursive: true });
		await writeFile(join(dir, ".docsnap", "staging", "stale.md"), "stale");
		expect(await write(dir, [page("guide")])).toMatchObject({ pages: 1 });
		expect(await files(dir)).toEqual(sorted(folderIndexName, "guide.md"));
	});

	test("finishes a commit a crash interrupted before anything else", async () => {
		const dir = await folderDir("folder-replay");
		await write(dir, [page("guide"), page("old")]);
		// A crash after the journal was written and one file moved.
		const index = {
			docsnap: 1,
			seed: seedUrl,
			scope: "/docs/",
			pages: [
				{
					path: "guide",
					url: `${seedUrl}guide`,
					contentHash: "new",
					files: ["guide.md"],
				},
				{
					path: "new",
					url: `${seedUrl}new`,
					contentHash: "new",
					files: ["new.md"],
				},
			],
		};
		await mkdir(join(dir, ".docsnap", "staging", "pages"), { recursive: true });
		await writeFile(
			join(dir, ".docsnap", "staging", "pages", "1.md"),
			"new page",
		);
		await writeFile(join(dir, "guide.md"), "moved before the crash");
		await writeFile(
			join(dir, ".docsnap", "commit.json"),
			JSON.stringify({
				index,
				files: [
					["pages/0.md", "guide.md"],
					["pages/1.md", "new.md"],
				],
				removals: ["old.md"],
			}),
		);
		// The next run replays the commit first, then reads nothing new.
		expect(await write(dir, [])).toMatchObject({
			pages: 0,
			kept: ["guide", "new"],
		});
		expect(await files(dir)).toEqual(
			sorted(folderIndexName, "guide.md", "new.md"),
		);
		expect(await readFile(join(dir, "new.md"), "utf8")).toBe("new page");
		expect(await readFile(join(dir, "guide.md"), "utf8")).toBe(
			"moved before the crash",
		);
		expect(
			(await readFolderIndex(dir))?.pages.map((entry) => entry.path),
		).toEqual(["guide", "new"]);
	});

	test("a commit stopped after any of its steps ends as if it had not stopped", async () => {
		// The folder a first run leaves, with a second run's commit staged: a
		// changed page, an unchanged one, a new one in a new directory, a
		// removed one, and a page cache.
		async function staged(label: string) {
			const dir = await folderDir(label);
			await write(dir, [page("guide"), page("same"), page("old/deep/page")]);
			const before = await contents(dir);
			const staging = join(dir, ".docsnap", "staging");
			await mkdir(join(staging, "pages"), { recursive: true });
			await mkdir(join(staging, ".docsnap", "cache"), { recursive: true });
			await writeFile(join(staging, "pages", "0.md"), "changed guide");
			await writeFile(join(staging, "pages", "1.md"), before["same.md"]!);
			await writeFile(join(staging, "pages", "2.md"), "new page");
			const record = ".docsnap/cache/0123456789abcdef.json.gz";
			await writeFile(join(staging, record), "record");
			const index = (await readFolderIndex(dir))!;
			const entry = (path: string) =>
				index.pages.find((each) => each.path === path)!;
			const plan: CommitPlan = {
				index: {
					...index,
					pages: [
						{ ...entry("guide"), contentHash: "changed" },
						{
							path: "new/page",
							url: `${seedUrl}new/page`,
							contentHash: "new",
							files: ["new/page.md"],
						},
						entry("same"),
					],
				},
				files: [
					["pages/0.md", "guide.md"],
					["pages/1.md", "same.md"],
					["pages/2.md", "new/page.md"],
					[record, record],
				],
				removals: ["old/deep/page.md"],
				cache: {
					docsnap: 1,
					extraction: "test",
					pages: {
						[`${seedUrl}guide`]: {
							page: `${seedUrl}guide`,
							file: "0123456789abcdef.json.gz",
							sourceHash: "source",
							contentType: "text/html",
						},
					},
				},
			};
			return { dir, plan, before };
		}
		const whole = await staged("folder-commit-whole");
		let steps = 0;
		for await (const _ of commitSteps(whole.dir, whole.plan)) steps++;
		await write(whole.dir, []);
		const after = await contents(whole.dir);
		expect(Object.keys(after)).toEqual(
			sorted(
				".docsnap/cache.json",
				".docsnap/cache/0123456789abcdef.json.gz",
				folderIndexName,
				"guide.md",
				"new/page.md",
				"same.md",
			),
		);
		for (let k = 0; k <= steps; k++) {
			const { dir, plan, before } = await staged("folder-commit-steps");
			const commit = commitSteps(dir, plan);
			for (let taken = 0; taken < k; taken++) await commit.next();
			// The next run finishes the commit from its journal, if it has one.
			await write(dir, []);
			expect({ k, folder: await contents(dir) }).toEqual({
				k,
				folder: k === 0 ? before : after,
			});
		}
	});

	test("a journal that cannot be read stops the next run, which keeps what was staged", async () => {
		const dir = await folderDir("folder-damaged-journal");
		await write(dir, [page("guide"), page("old")]);
		const journal = join(dir, ".docsnap", "commit.json");
		await mkdir(join(dir, ".docsnap", "staging"), { recursive: true });
		await writeFile(join(dir, ".docsnap", "staging", "new.md"), "staged");
		await writeFile(journal, '{"index": {"docsnap": 1, "seed": "https://');
		const error = await write(dir, [page("guide")]).catch((caught) => caught);
		expect(error).toBeInstanceOf(InputError);
		expect(error.message).toBe(
			`${journal} is damaged, so the commit it records cannot be finished`,
		);
		expect(error.next).toBe(
			`Remove ${journal} and ${join(dir, ".docsnap", "staging")} to abandon that commit, then run again to rewrite the folder.`,
		);
		// Nothing moved and nothing was removed.
		expect(await files(dir)).toEqual(
			sorted(
				".docsnap/commit.json",
				".docsnap/staging/new.md",
				folderIndexName,
				"guide.md",
				"old.md",
			),
		);
	});

	test("the journal and the index reach the disk before anything relies on them", async () => {
		const dir = await folderDir("folder-sync");
		await mkdir(dir);
		const folder = (await stat(dir)).ino;
		const index = join(dir, folderIndexName);
		// What each sync was of, and which file the index was at the time.
		const syncs: Array<{ ino: number; directory: boolean; index?: number }> =
			[];
		const probe = await open(dir, "r");
		const handles = Object.getPrototypeOf(probe);
		await probe.close();
		const sync = handles.sync;
		const spy = spyOn(handles, "sync").mockImplementation(function (
			this: FileHandle,
		) {
			const info = fstatSync(this.fd);
			const current = statSync(index, { throwIfNoEntry: false })?.ino;
			syncs.push({
				ino: info.ino,
				directory: info.isDirectory(),
				...(current === undefined ? {} : { index: current }),
			});
			return sync.call(this);
		});
		try {
			await write(dir, [page("guide"), page("api/client")]);
		} finally {
			spy.mockRestore();
		}
		const written = (await stat(index)).ino;
		// Pages are not synced one by one.
		expect(
			syncs.map(({ ino, directory, index: current }) =>
				directory
					? ino === folder
						? "folder"
						: "state directory"
					: ino !== written
						? "journal"
						: current === written
							? "index after its rename"
							: "index before its rename",
			),
		).toEqual([
			"journal",
			"state directory",
			"index before its rename",
			"folder",
		]);
	});

	test("gives a page with a very long URL a short path", async () => {
		const dir = await folderDir("folder-long-url");
		const long = page(
			Array.from(
				{ length: 50 },
				(_, index) => `part-${index}-${"x".repeat(100)}`,
			).join("/"),
		);
		expect(await write(dir, [long])).toMatchObject({ pages: 1 });
		const [written] = (await files(dir)).filter((file) => file.endsWith(".md"));
		expect(written!.length).toBeLessThan(200);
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

	test("refuses a folder that holds another site's or another scope's crawl", async () => {
		const dir = await folderDir("folder-other-site");
		await write(dir, [page("guide")]);
		const before = await files(dir);
		const other = testPage("https://other.example.com/docs/guide", "# Other");
		const error = await write(dir, [other], {
			seedUrl: "https://other.example.com/docs/",
		}).catch((caught) => caught);
		expect(error).toBeInstanceOf(InputError);
		expect(error.message).toBe(
			`${dir} holds a crawl of https://docs.example.com/docs/, not https://other.example.com/docs/`,
		);
		expect(error.next).toBe(
			"Write each site into a folder of its own: choose another directory with -o, or remove this one first.",
		);
		await expect(
			write(dir, [page("api/client")], { scope: "/docs/api/" }),
		).rejects.toThrow(
			`${dir} holds a crawl of https://docs.example.com/docs/, not https://docs.example.com/docs/api/`,
		);
		expect(await files(dir)).toEqual(before);
		// Any page of the same site and scope may seed the crawl.
		expect(
			await write(dir, [page("guide")], { seedUrl: `${seedUrl}guide` }),
		).toMatchObject({ pages: 1, unchanged: 1 });
	});

	test.each([
		['{"docsnap": 2}', "is not a DocSnap index"],
		["{ damaged", "is not a DocSnap index: it is not JSON"],
	])(
		"refuses a docsnap.json that is not a DocSnap index: %s",
		async (index, reason) => {
			const dir = await folderDir("folder-bad-index");
			await write(dir, [page("guide")]);
			await writeFile(join(dir, folderIndexName), index);
			const error = await write(dir, [page("other")]).catch((caught) => caught);
			expect(error).toBeInstanceOf(InputError);
			expect(error.message).toBe(`${join(dir, folderIndexName)} ${reason}`);
			expect(error.next).toBe(
				`DocSnap tells its own files from others' by ${folderIndexName}. Choose an empty directory with -o, or remove ${dir} and run again.`,
			);
			expect(await files(dir)).toEqual(sorted(folderIndexName, "guide.md"));
		},
	);

	test("refuses a docsnap.json it will not read, with the same way out", async () => {
		const dir = await folderDir("folder-linked-index");
		await write(dir, [page("guide")]);
		const index = join(dir, folderIndexName);
		const elsewhere = join(await tempDir("folder-index-elsewhere"), "index");
		await writeFile(elsewhere, await readFile(index));
		await rm(index);
		await symlink(elsewhere, index);
		const error = await write(dir, [page("other")]).catch((caught) => caught);
		expect(error).toBeInstanceOf(InputError);
		expect(error.message).toBe(`Refusing to read ${index}: it is a symlink`);
		expect(error.next).toContain(`remove ${dir} and run again`);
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
		expect(await write(dir, [page("guide")])).toMatchObject({
			removed: ["escape", "stale"],
		});
		expect(await readFile(join(dir, "keep.md"), "utf8")).toBe("keep");
		expect(await readFile(join(outside, "victim.md"), "utf8")).toBe("victim");
	});
});
