import { describe, expect, onTestFinished, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { archive, at, history } from "../src/archive/archive.ts";
import { git } from "../src/archive/git.ts";
import { allowTestOrigin, tempDir } from "./fixtures.ts";

// A small docs site whose pages, links, and failures a test can change
// between archive runs.
function site() {
	const state = {
		pages: new Map<string, string>([
			["/docs/", "Home"],
			["/docs/a", "Alpha"],
			["/docs/b", "Beta"],
		]),
		failing: new Set<string>(),
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /\n");
			// An outage that asks to be retried at once, so tests do not
			// wait out the retry backoff.
			if (state.failing.has(path))
				return new Response("unavailable", {
					status: 503,
					headers: { "retry-after": "0" },
				});
			const title = state.pages.get(path);
			if (!title) return new Response("missing", { status: 404 });
			const links =
				path === "/docs/"
					? [...state.pages.keys()]
							.filter((page) => page !== "/docs/")
							.map((page) => `<a href="${page}">${page}</a>`)
							.join("")
					: "";
			return new Response(
				`<main><h1>${title}</h1><p>${`${title} is documented here for the archive test. `.repeat(8)}</p>${links}</main>`,
				{ headers: { "content-type": "text/html" } },
			);
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = `http://127.0.0.1:${server.port}`;
	allowTestOrigin(origin);
	return { origin, state };
}

async function repo() {
	return join(await tempDir("archive"), "repo");
}

const options = { render: "never" as const, timeoutMs: 2_000 };

async function commits(repoDir: string) {
	const log = await git(repoDir, ["log", "--format=%s"], {
		allowFailure: true,
	});
	return log.stdout.split("\n").filter(Boolean);
}

describe("archive", () => {
	test("commits the first crawl into host/scope and nothing when unchanged", async () => {
		const { origin } = site();
		const repoDir = await repo();
		const first = await archive(`${origin}/docs/`, {
			...options,
			repo: repoDir,
		});
		expect(first.crawl).toMatchObject({ pages: 3, complete: true });
		expect(first.changes).toEqual({ added: 4, modified: 0, deleted: 0 });
		expect(first.commit).toMatch(/^[0-9a-f]{40}$/);
		expect(first.dir).toBe(
			join(repoDir, `127.0.0.1_${new URL(origin).port}`, "docs"),
		);
		expect(await readFile(join(first.dir, "a.md"), "utf8")).toContain(
			"Alpha is documented here",
		);
		// Run state stays out of the history, and the repository is clean.
		expect(await readFile(join(repoDir, ".gitignore"), "utf8")).toBe(
			".docsnap/\n",
		);
		expect((await git(repoDir, ["status", "--short"])).stdout).toBe("");

		const second = await archive(`${origin}/docs/`, {
			...options,
			repo: repoDir,
		});
		expect(second.commit).toBeUndefined();
		expect(second.changes).toEqual({ added: 0, modified: 0, deleted: 0 });
		expect(await commits(repoDir)).toHaveLength(1);
		// The commit counts pages in its subject and names them in its body.
		const message = await git(repoDir, ["log", "-1", "--format=%B"]);
		expect(message.stdout.trim()).toBe(
			[
				`127.0.0.1:${new URL(origin).port}: 3 added, 0 changed, 0 removed of 3 pages`,
				`${origin}/docs/`,
				"Added:\n  a\n  b\n  index",
			].join("\n\n"),
		);
	});

	test("commits a changed page and, after a complete crawl, a removed one", async () => {
		const { origin, state } = site();
		const repoDir = await repo();
		await archive(`${origin}/docs/`, { ...options, repo: repoDir });
		state.pages.set("/docs/a", "Alpha two");
		state.pages.delete("/docs/b");
		const next = await archive(`${origin}/docs/`, {
			...options,
			repo: repoDir,
		});
		expect(next.crawl.complete).toBe(true);
		// a.md changed; b.md went; the index and the home page's links changed.
		expect(next.changes).toMatchObject({ modified: 3, deleted: 1 });
		expect(next.commit).toBeDefined();
	});

	test("an incomplete crawl deletes nothing, however many pages failed", async () => {
		const { origin, state } = site();
		const repoDir = await repo();
		const first = await archive(`${origin}/docs/`, {
			...options,
			repo: repoDir,
		});
		state.failing.add("/docs/a");
		state.failing.add("/docs/b");
		const outage = await archive(`${origin}/docs/`, {
			...options,
			repo: repoDir,
		});
		expect(outage.crawl.complete).toBe(false);
		expect(outage.changes.deleted).toBe(0);
		expect(await readFile(join(first.dir, "a.md"), "utf8")).toContain("Alpha");
		expect(await readFile(join(first.dir, "b.md"), "utf8")).toContain("Beta");
	});

	test("history lists a page's versions and at reads one by date or commit", async () => {
		const { origin, state } = site();
		const repoDir = await repo();
		// Each archive commits at a date of the test's choosing.
		const commitAt = (date: string) => {
			process.env["GIT_AUTHOR_DATE"] = date;
			process.env["GIT_COMMITTER_DATE"] = date;
		};
		onTestFinished(() => {
			delete process.env["GIT_AUTHOR_DATE"];
			delete process.env["GIT_COMMITTER_DATE"];
		});
		commitAt("2026-09-01T09:00:00Z");
		const first = await archive(`${origin}/docs/`, {
			...options,
			repo: repoDir,
		});
		const between = "2026-09-02";
		commitAt("2026-09-03T09:00:00Z");
		state.pages.set("/docs/a", "Alpha two");
		const second = await archive(`${origin}/docs/`, {
			...options,
			repo: repoDir,
		});

		const versions = await history(`${origin}/docs/a`, { repo: repoDir });
		expect(versions.path).toBe(
			join(`127.0.0.1_${new URL(origin).port}`, "docs", "a.md"),
		);
		expect(versions.entries.map((entry) => entry.commit)).toEqual([
			second.commit!,
			first.commit!,
		]);

		const before = await at(`${origin}/docs/a`, between, { repo: repoDir });
		expect(before.commit).toBe(first.commit!);
		expect(before.content).toContain("Alpha is documented here");
		const latest = await at(`${origin}/docs/a`, second.commit!, {
			repo: repoDir,
		});
		expect(latest.content).toContain("Alpha two is documented here");
		await expect(
			at(`${origin}/docs/a`, "2000-01-01", { repo: repoDir }),
		).rejects.toThrow("No archived version");
		await expect(
			history(`${origin}/docs/never`, { repo: repoDir }),
		).rejects.toThrow("not in the archive");
	});

	test("inside another project's repository, keeps a repository of its own", async () => {
		const { origin } = site();
		const project = await tempDir("archive-project");
		await git(project, ["init", "--quiet"]);
		const result = await archive(`${origin}/docs/`, {
			...options,
			repo: join(project, "snapshots"),
		});
		expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
		expect(await commits(join(project, "snapshots"))).toHaveLength(1);
		// The project's own history is untouched.
		expect(await commits(project)).toEqual([]);
	});

	test("refuses the home directory and reads-nothing runs commit nothing", async () => {
		await expect(
			archive("https://docs.example.com/docs/", { repo: homedir() }),
		).rejects.toThrow(`Refusing to archive into ${homedir()}`);
		const { origin, state } = site();
		const repoDir = await repo();
		await archive(`${origin}/docs/`, { ...options, repo: repoDir });
		state.failing.add("/docs/");
		const down = await archive(`${origin}/docs/`, {
			...options,
			repo: repoDir,
		});
		expect(down).toMatchObject({
			crawl: { pages: 0, seedFailure: { error: "HTTP 503" } },
			changes: { added: 0, modified: 0, deleted: 0 },
		});
		expect(down.commit).toBeUndefined();
		expect(await commits(repoDir)).toHaveLength(1);
	});

	test("concurrent runs into one repository take turns", async () => {
		const { origin } = site();
		const repoDir = await repo();
		const [one, two] = await Promise.all([
			archive(`${origin}/docs/`, { ...options, repo: repoDir }),
			archive(`${origin}/docs/`, { ...options, repo: repoDir }),
		]);
		// Whichever ran first committed; the other found nothing to add.
		expect([one.commit, two.commit].filter(Boolean)).toHaveLength(1);
		expect(await commits(repoDir)).toHaveLength(1);
	});
});
