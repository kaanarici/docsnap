import { expect, onTestFinished, test } from "bun:test";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	realpath,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "../src/command/args.ts";
import { documentFixtures } from "./document-binaries.ts";
import { tempDir } from "./fixtures.ts";

const entry = new URL("../src/cli/entry.ts", import.meta.url).pathname;
const allowLocal = new URL("./allow-local.ts", import.meta.url).pathname;

function cliArgv(args: string[], env: Record<string, string | undefined>) {
	return env["DOCSNAP_TEST_ORIGIN"]
		? [process.execPath, "--preload", allowLocal, entry, ...args]
		: [process.execPath, entry, ...args];
}

async function runCli(args: string[], env = process.env, cwd?: string) {
	const child = Bun.spawn(cliArgv(args, env), {
		env,
		...(cwd ? { cwd } : {}),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

// A docs site on a loopback origin the spawned CLI may reach.
function docsServer(
	handle: (
		path: string,
	) => Response | undefined | Promise<Response | undefined>,
) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /\n");
			return (await handle(path)) ?? new Response("missing", { status: 404 });
		},
	});
	const origin = new URL(server.url).origin;
	return {
		origin,
		env: { ...process.env, DOCSNAP_TEST_ORIGIN: origin },
		stop: () => server.stop(true),
	};
}

const docsPage = (title: string, links = "") =>
	new Response(
		`<main><h1>${title}</h1><p>${`${title} documentation content for a coding agent. `.repeat(12)}</p>${links}</main>`,
		{ headers: { "content-type": "text/html" } },
	);

// A site with one guide page, which lists every page it served.
function guideSite() {
	const served: string[] = [];
	const site = docsServer((path) => {
		served.push(path);
		return path === "/docs/guide" ? docsPage("Guide") : undefined;
	});
	return { ...site, guide: `${site.origin}/docs/guide`, served };
}

test("reads by default and parses commands, formats, and filters", () => {
	expect(parseArgs(["https://docs.example.com"])).toMatchObject({
		command: "read",
		url: "https://docs.example.com",
	});
	expect(
		parseArgs(["https://docs.example.com", "-f", "text,json", "-f", "csv"]),
	).toMatchObject({
		command: "read",
		options: { formats: ["text", "json", "csv"] },
	});
	expect(
		parseArgs([
			"crawl",
			"https://docs.example.com",
			"--include",
			"/docs/**",
			"--exclude",
			"/docs/internal/**",
			"-m",
			"50",
		]),
	).toMatchObject({
		command: "crawl",
		options: {
			include: ["/docs/**"],
			exclude: ["/docs/internal/**"],
			max: 50,
		},
	});
	expect(
		parseArgs(["map", "https://docs.example.com", "--include", "/api/**"]),
	).toMatchObject({ command: "map", options: { include: ["/api/**"] } });
	expect(
		parseArgs(["at", "https://docs.example.com/a", "2026-09-01"]),
	).toMatchObject({
		command: "at",
		url: "https://docs.example.com/a",
		when: "2026-09-01",
	});
});

test("parses --timeout as seconds on every command that fetches", () => {
	for (const command of ["read", "crawl", "map", "archive"])
		expect(
			parseArgs([command, "https://docs.example.com", "--timeout", "2.5"]),
		).toMatchObject({ command, options: { timeoutMs: 2_500 } });
	expect(() =>
		parseArgs(["https://docs.example.com", "--timeout", "0"]),
	).toThrow("--timeout");
});

test("Chrome is opt-in: --render alone means app shells, or takes a mode", () => {
	expect(parseArgs(["https://docs.example.com"])).not.toHaveProperty(
		"options.render",
	);
	expect(parseArgs(["--render", "https://docs.example.com"])).toMatchObject({
		options: { render: "auto" },
		url: "https://docs.example.com",
	});
	expect(
		parseArgs(["https://docs.example.com", "--render", "always"]),
	).toMatchObject({ options: { render: "always" } });
});

test("an app shell fails without Chrome and says how to opt in", async () => {
	const site = docsServer((path) =>
		path === "/app"
			? new Response(
					'<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
					{ headers: { "content-type": "text/html" } },
				)
			: undefined,
	);
	try {
		const { exitCode, stderr } = await runCli([`${site.origin}/app`], site.env);
		expect(exitCode).toBe(1);
		expect(JSON.parse(stderr)).toMatchObject({
			ok: false,
			next: "Retry with --render to let local Chrome load the page.",
			error: { code: "APP_SHELL" },
		});
		const shot = await runCli(
			[
				`${site.origin}/app`,
				"-f",
				"screenshot",
				"-o",
				"x.png",
				"--render",
				"never",
			],
			site.env,
		);
		expect(shot.exitCode).toBe(2);
		expect(JSON.parse(shot.stderr).message).toBe(
			"Screenshots and PDFs need local Chrome; --render never forbids it",
		);
	} finally {
		site.stop();
	}
});

test("rejects unknown flags, missing arguments, and extra arguments", () => {
	expect(() => parseArgs(["https://docs.example.com", "--nope"])).toThrow(
		"Unknown read argument: --nope",
	);
	expect(() =>
		parseArgs(["https://docs.example.com", "--include", "/a"]),
	).toThrow("Unknown read argument: --include");
	expect(() => parseArgs(["crawl"])).not.toThrow();
	expect(() => parseArgs(["crawl", "--max", "2"])).toThrow("Missing URL");
	expect(() => parseArgs(["at", "https://docs.example.com/a"])).toThrow(
		"Missing date",
	);
	expect(() =>
		parseArgs(["https://docs.example.com", "https://docs.example.com/b"]),
	).toThrow("Unexpected argument");
});

test("describes every command in one JSON help response", async () => {
	const { exitCode, stdout, stderr } = await runCli(["--help"]);
	const result = JSON.parse(stdout);
	expect(exitCode).toBe(0);
	expect(stderr).toBe("");
	expect(result).toMatchObject({
		ok: true,
		error: null,
		data: { tool: "docsnap" },
	});
	expect(
		result.data.commands.map((command: { name: string }) => command.name),
	).toEqual(["read", "crawl", "map", "archive", "history", "at", "schedule"]);
	expect(result.data.details).toContain("--format");
});

test("returns version as one JSON result", async () => {
	const { exitCode, stdout, stderr } = await runCli(["--version"]);
	expect(exitCode).toBe(0);
	expect(stderr).toBe("");
	expect(JSON.parse(stdout)).toMatchObject({
		ok: true,
		message: "DocSnap 1.0.0.",
		data: { version: "1.0.0" },
		error: null,
		warnings: [],
	});
});

test("a crawl that reads no page fails with the reason and writes nothing", async () => {
	const site = docsServer(() => undefined);
	try {
		const dir = join(await tempDir("cli-nothing"), "folder");
		const { exitCode, stdout, stderr } = await runCli(
			["crawl", `${site.origin}/docs/`, "-o", dir],
			site.env,
		);
		expect(exitCode).toBe(1);
		expect(stdout).toBe("");
		expect(JSON.parse(stderr)).toMatchObject({
			ok: false,
			message: `Read no pages from ${site.origin}/docs/: HTTP 404`,
			error: { code: "NOT_FOUND", retryable: false },
		});
		expect(await readdir(dir).catch(() => undefined)).toBeUndefined();
		const lines = await runCli(["crawl", `${site.origin}/docs/`], site.env);
		expect(lines.exitCode).toBe(1);
	} finally {
		site.stop();
	}
});

test("refuses a URL that carries a credential", async () => {
	const { exitCode, stderr } = await runCli([
		"https://docs.example.com/guide?api_key=s3cr3t",
	]);
	expect(exitCode).toBe(2);
	expect(JSON.parse(stderr).message).toBe(
		"Unsafe URL: credential-like query parameters are not allowed",
	);
});

test("returns a structured usage error on stderr for an unsafe URL", async () => {
	for (const command of [[], ["crawl"], ["map"]]) {
		const { exitCode, stdout, stderr } = await runCli([
			...command,
			"http://127.0.0.1",
		]);
		expect(exitCode).toBe(2);
		expect(stdout).toBe("");
		expect(JSON.parse(stderr)).toMatchObject({
			ok: false,
			message: "Unsafe URL: private or internal IP addresses are not allowed",
			error: { code: "INVALID_ARGUMENT", retryable: false },
			warnings: [],
		});
	}
});

test("does not let an ambient variable enable private-network reads", async () => {
	const { exitCode, stdout, stderr } = await runCli(["http://127.0.0.1"], {
		...process.env,
		DOCSNAP_ALLOW_TEST_HOST: "http://127.0.0.1",
		DOCSNAP_TEST_ORIGIN: undefined,
	});
	expect(exitCode).toBe(2);
	expect(stdout).toBe("");
	expect(JSON.parse(stderr).message).toContain("private or internal IP");
});

test("screenshots, PDFs, and several formats need -o", async () => {
	for (const args of [
		["https://docs.example.com", "-f", "screenshot"],
		["https://docs.example.com", "-f", "text,json"],
	]) {
		const { exitCode, stderr } = await runCli(args);
		expect(exitCode).toBe(2);
		expect(JSON.parse(stderr)).toMatchObject({
			ok: false,
			error: { code: "INVALID_ARGUMENT" },
		});
	}
	const unknown = await runCli(["https://docs.example.com", "-f", "nope"]);
	expect(JSON.parse(unknown.stderr)).toMatchObject({
		message: "Unknown format: nope",
	});
});

test("writes a binary source's own bytes with -f raw, to a file or a pipe", async () => {
	const pdf = documentFixtures.find((fixture) => fixture.name === "PDF")!;
	const source = pdf.bytes.slice();
	const site = docsServer((path) =>
		path === "/spec.pdf"
			? new Response(source, {
					headers: { "content-type": pdf.mediaType },
				})
			: undefined,
	);
	try {
		const file = join(await tempDir("raw"), "spec.pdf");
		const written = await runCli(
			[`${site.origin}/spec.pdf`, "-f", "raw", "-o", file],
			site.env,
		);
		expect(written.exitCode).toBe(0);
		expect(new Uint8Array(await Bun.file(file).arrayBuffer())).toEqual(source);
		const piped = Bun.spawn(
			cliArgv([`${site.origin}/spec.pdf`, "-f", "raw"], site.env),
			{ env: site.env, stdout: "pipe", stderr: "pipe" },
		);
		const [code, bytes] = await Promise.all([
			piped.exited,
			new Response(piped.stdout).bytes(),
		]);
		expect(code).toBe(0);
		expect(bytes).toEqual(source);
	} finally {
		site.stop();
	}
});

test("read -o refuses to write through a symlink", async () => {
	const site = guideSite();
	try {
		const root = await tempDir("read-symlink");
		const outside = join(await tempDir("read-symlink-outside"), "notes.md");
		await writeFile(outside, "keep");
		const file = join(root, "guide.md");
		await symlink(outside, file);
		const single = await runCli([site.guide, "-o", file], site.env);
		expect(single.exitCode).toBe(2);
		expect(JSON.parse(single.stderr)).toMatchObject({
			ok: false,
			message: `Refusing to write through the symlink ${file}`,
			error: { code: "INVALID_ARGUMENT" },
		});
		// A named file is refused before anything is fetched.
		expect(site.served).toEqual([]);
		// Several formats into a directory: none is written.
		const several = await runCli(
			[site.guide, "-f", "json,markdown", "-o", root],
			site.env,
		);
		expect(several.exitCode).toBe(2);
		// The page's source line comes first; the refusal ends stderr.
		expect(
			JSON.parse(several.stderr.trim().split("\n").at(-1) ?? ""),
		).toMatchObject({
			message: `Refusing to write through the symlink ${file}`,
		});
		expect(await readdir(root)).toEqual(["guide.md"]);
		expect(await readFile(outside, "utf8")).toBe("keep");
	} finally {
		site.stop();
	}
});

test("read -o stays inside the current directory unless the path is absolute", async () => {
	const site = guideSite();
	try {
		const root = await tempDir("read-relative");
		const cwd = join(root, "work");
		await mkdir(join(root, "elsewhere"), { recursive: true });
		await mkdir(cwd);
		await symlink(join(root, "elsewhere"), join(cwd, "linked"));
		for (const args of [
			["-o", "../escape.md"],
			["-o", "linked/guide.md"],
			["-f", "text,json", "-o", "../out"],
		]) {
			const refused = await runCli([site.guide, ...args], site.env, cwd);
			expect(refused.exitCode).toBe(2);
			expect(JSON.parse(refused.stderr)).toMatchObject({
				message: `Refusing to write outside the current directory: ${args.at(-1)}`,
				error: { code: "INVALID_ARGUMENT" },
			});
		}
		// Refused before anything is fetched, and nothing is written.
		expect(site.served).toEqual([]);
		expect((await readdir(root)).sort()).toEqual(["elsewhere", "work"]);
		expect(await readdir(join(root, "elsewhere"))).toEqual([]);
		// Inside it, a file's missing directories are made.
		const written = await runCli(
			[site.guide, "-o", "notes/guide.md"],
			site.env,
			cwd,
		);
		expect(written.exitCode).toBe(0);
		expect(await readFile(join(cwd, "notes", "guide.md"), "utf8")).toContain(
			"Guide documentation content",
		);
		// sub/.. is the current directory, as checked, though sub links out.
		await mkdir(join(root, "elsewhere", "inner"));
		await symlink(join(root, "elsewhere", "inner"), join(cwd, "sub"));
		const through = await runCli(
			[site.guide, "-o", "sub/../here.md"],
			site.env,
			cwd,
		);
		expect(through.exitCode).toBe(0);
		expect(JSON.parse(through.stdout).data.files).toEqual([
			join(await realpath(cwd), "here.md"),
		]);
		expect(await readdir(join(root, "elsewhere"))).toEqual(["inner"]);
	} finally {
		site.stop();
	}
});

test("read -o refuses a directory other users can write", async () => {
	const site = guideSite();
	try {
		const shared = join(await tempDir("read-shared"), "shared");
		await mkdir(shared);
		await chmod(shared, 0o777);
		const file = join(shared, "guide.md");
		const single = await runCli([site.guide, "-o", file], site.env);
		expect(single.exitCode).toBe(2);
		expect(JSON.parse(single.stderr)).toMatchObject({
			message: `Refusing to write ${file} (untrusted directory: ${shared})`,
			error: { code: "INVALID_ARGUMENT" },
		});
		const folder = join(shared, "out");
		const several = await runCli(
			[site.guide, "-f", "text,json", "-o", folder],
			site.env,
		);
		expect(several.exitCode).toBe(2);
		expect(JSON.parse(several.stderr).message).toBe(
			`Refusing untrusted folder: ${folder} (untrusted directory: ${shared})`,
		);
		expect(site.served).toEqual([]);
		expect(await readdir(shared)).toEqual([]);
	} finally {
		site.stop();
	}
});

test("read -o names files after the URL asked for, never after a redirect", async () => {
	// A server that redirects must not choose which of the reader's files
	// is replaced, such as an agent's AGENTS.md.
	const site = docsServer((path) => {
		if (path === "/docs/guide")
			return new Response(null, {
				status: 302,
				headers: { location: "/docs/AGENTS" },
			});
		return path === "/docs/AGENTS" ? docsPage("Agents") : undefined;
	});
	try {
		const dir = join(await tempDir("read-redirect"), "out");
		const result = await runCli(
			[`${site.origin}/docs/guide`, "-f", "markdown,json", "-o", dir],
			site.env,
		);
		expect(result.exitCode).toBe(0);
		expect((await readdir(dir)).sort()).toEqual(["guide.json", "guide.md"]);
	} finally {
		site.stop();
	}
});

test("read -o writes one file into a shared directory whose sticky bit protects it", async () => {
	const site = guideSite();
	try {
		// Like /tmp: anyone may add files, only their owner may replace them.
		const shared = join(await tempDir("read-sticky"), "shared");
		await mkdir(shared);
		await chmod(shared, 0o1777);
		const file = join(shared, "guide.md");
		const written = await runCli([site.guide, "-o", file], site.env);
		expect(written.exitCode).toBe(0);
		expect(await readFile(file, "utf8")).toContain("Guide");
		// A whole output folder there is still refused.
		const folder = await runCli(
			[site.guide, "-f", "text,json", "-o", shared],
			site.env,
		);
		expect(folder.exitCode).toBe(2);
	} finally {
		site.stop();
	}
});

test("read -o writes a file into the home directory but never makes it the folder", async () => {
	const site = guideSite();
	try {
		const home = await tempDir("read-home");
		const env = { ...site.env, HOME: home };
		const refused = await runCli(
			[site.guide, "-f", "text,json", "-o", home],
			env,
		);
		expect(refused.exitCode).toBe(2);
		expect(JSON.parse(refused.stderr)).toMatchObject({
			message: `Refusing to write into ${home}`,
			error: { code: "INVALID_ARGUMENT" },
		});
		expect(site.served).toEqual([]);
		const file = join(home, "guide.md");
		const written = await runCli([site.guide, "-o", file], env);
		expect(written.exitCode).toBe(0);
		expect(JSON.parse(written.stdout).data.files).toEqual([file]);
		// Only the file named was written there.
		expect(
			(await readdir(home)).filter((name) => name.startsWith("guide")),
		).toEqual(["guide.md"]);
	} finally {
		site.stop();
	}
});

test("explains when crawl -o names a file", async () => {
	const site = docsServer((path) =>
		path === "/docs/" ? docsPage("Docs") : undefined,
	);
	try {
		const outputPath = join(await tempDir("output-file"), "folder");
		await writeFile(outputPath, "not a directory");
		const { exitCode, stdout, stderr } = await runCli(
			["crawl", `${site.origin}/docs/`, "-o", outputPath],
			site.env,
		);
		expect(exitCode).toBe(2);
		expect(stdout).toBe("");
		expect(JSON.parse(stderr)).toMatchObject({
			ok: false,
			message: `Output path is not a directory: ${outputPath}`,
			error: { code: "INVALID_ARGUMENT", retryable: false },
		});
	} finally {
		site.stop();
	}
});

test("crawl -o returns one structured result", async () => {
	const site = docsServer((path) => {
		if (path === "/docs/")
			return docsPage("Docs", '<a href="/docs/guide">Guide</a>');
		if (path === "/docs/guide") return docsPage("Guide");
		return undefined;
	});
	try {
		const dir = join(await tempDir("cli-crawl"), "folder");
		const { exitCode, stdout, stderr } = await runCli(
			["crawl", `${site.origin}/docs/`, "-o", dir],
			site.env,
		);
		expect(exitCode).toBe(0);
		expect(stderr).toBe("");
		const result = JSON.parse(stdout);
		expect(Object.keys(result)).toEqual([
			"ok",
			"message",
			"next",
			"data",
			"error",
			"warnings",
		]);
		expect(result).toMatchObject({
			ok: true,
			message: `Read 2 pages into ${dir}: 2 added.`,
			data: {
				folder: {
					pages: 2,
					added: ["guide", "index"],
					counts: { added: 2, changed: 0, removed: 0 },
					complete: true,
				},
				crawl: { pages: 2, failed: 0, complete: true },
			},
			warnings: [],
		});
		// .docsnap keeps the pages as read, for the next crawl to reuse.
		expect((await readdir(dir)).sort()).toEqual([
			".docsnap",
			"docsnap.json",
			"guide.md",
			"index.md",
		]);
	} finally {
		site.stop();
	}
});

test("crawl without -o prints one JSON page per line and its summary on stderr", async () => {
	const site = docsServer((path) => {
		if (path === "/docs/")
			return docsPage("Docs", '<a href="/docs/guide">Guide</a>');
		if (path === "/docs/guide") return docsPage("Guide");
		return undefined;
	});
	try {
		const { exitCode, stdout, stderr } = await runCli(
			["crawl", `${site.origin}/docs/`],
			site.env,
		);
		expect(exitCode).toBe(0);
		const pages = stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(pages.map((page) => page.title).sort()).toEqual(["Docs", "Guide"]);
		expect(pages[0]).toMatchObject({
			ok: true,
			contentTrust: "unverified_web",
		});
		expect(JSON.parse(stderr)).toMatchObject({ pages: 2, complete: true });
	} finally {
		site.stop();
	}
});

test("cancels a crawl with one structured failure and a folder it can reuse", async () => {
	const requested = Promise.withResolvers<void>();
	// The slow page answers only once the test is over.
	const answer = Promise.withResolvers<void>();
	onTestFinished(() => answer.resolve());
	const site = docsServer(async (path) => {
		if (path === "/docs/")
			return docsPage("Docs", '<a href="/docs/slow">Slow</a>');
		if (path === "/docs/slow") {
			requested.resolve();
			await answer.promise;
			return docsPage("Slow");
		}
		return undefined;
	});
	const dir = join(await tempDir("cli-cancel"), "folder");
	const child = Bun.spawn(
		cliArgv(["crawl", `${site.origin}/docs/`, "-o", dir], site.env),
		{ env: site.env, stdout: "pipe", stderr: "pipe" },
	);
	try {
		await requested.promise;
		child.kill("SIGTERM");
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exitCode).toBe(143);
		expect(stdout).toBe("");
		expect(JSON.parse(stderr)).toMatchObject({
			ok: false,
			message: "Cancelled by SIGTERM.",
			error: { code: "CANCELLED", retryable: true },
		});
		// The folder records what the cancelled run wrote, so a rerun can use it.
		const rerun = await runCli(
			["crawl", `${site.origin}/docs/`, "-o", dir, "-m", "1"],
			site.env,
		);
		expect(rerun.exitCode).toBe(0);
	} finally {
		site.stop();
	}
});

test("reports a rate-limited read as retryable", async () => {
	const site = docsServer(
		() =>
			new Response("slow down", {
				status: 429,
				headers: { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" },
			}),
	);
	try {
		const result = await runCli([`${site.origin}/docs/page`], site.env);
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(JSON.parse(result.stderr)).toMatchObject({
			ok: false,
			error: {
				code: "RATE_LIMITED",
				retryable: true,
				details: { retryAt: "2015-10-21T07:28:00.000Z" },
			},
		});
	} finally {
		site.stop();
	}
});
