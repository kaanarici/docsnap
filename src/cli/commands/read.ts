import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { ReadFlags } from "../../command/args.ts";
import { InputError } from "../../core/errors.ts";
import {
	assertOutputFile,
	assertOutputFolder,
	assertReplaceableFile,
} from "../../core/fs-safety.ts";
import type { Page, ReadFailure } from "../../core/types.ts";
import { captureUnavailable, pageWarnings } from "../../read/page.ts";
import { read } from "../../read/read.ts";
import { publicUrl } from "../../settings.ts";
import {
	type Format,
	formatExtensions,
	formatPage,
	isCaptureFormat,
	pageJson,
} from "../../write/formats.ts";
import { fail, pageFailure, succeed } from "../respond.ts";

// A read prints one format on stdout, or writes every requested format with
// -o. Source metadata goes to stderr.
export async function runRead(
	url: string,
	flags: ReadFlags,
	signal: AbortSignal,
): Promise<void> {
	const { formats: wanted, out, ...options } = flags;
	const formats: [Format, ...Format[]] = hasItems(wanted)
		? wanted
		: ["markdown"];
	const output = await checkOutput(formats, out, options.render);
	const result = await read(url, {
		...options,
		signal,
		...(formats.includes("raw") ? { raw: true } : {}),
		...(formats.includes("screenshot") ? { screenshot: true } : {}),
		...(formats.includes("pdf") ? { pdf: true } : {}),
	});
	signal.throwIfAborted();
	if (!result.ok) {
		// Asked for JSON on stdout, the failure is the output.
		if (!output && formats.length === 1 && formats[0] === "json") {
			process.stdout.write(`${JSON.stringify(pageJson(result))}\n`);
			process.exitCode = 1;
			return;
		}
		return failRead(result, flags);
	}
	// A screenshot or PDF that could not be captured fails the read, and
	// says why.
	for (const format of formats.filter(isCaptureFormat)) {
		const capture = result[format];
		if (!capture?.ok)
			throw new Error(
				capture
					? captureUnavailable(format, capture)
					: `No ${format} was captured`,
			);
	}
	process.stderr.write(
		`${JSON.stringify({
			contentTrust: result.contentTrust,
			sourceUrl: result.sourceUrl ?? result.finalUrl,
			...(result.title ? { title: result.title } : {}),
			warnings: [...result.qualityReasons, ...pageWarnings(result)],
			...(result.selection ? { selection: result.selection } : {}),
		})}\n`,
	);
	if (!output) {
		const [format] = formats;
		const content = formatPage(result, format);
		if (content === undefined)
			throw new InputError(`The page has no ${format} output`);
		// Bytes go to a file or a pipe, never a terminal.
		if (typeof content !== "string" && process.stdout.isTTY)
			throw new InputError(
				`The ${format} output is binary`,
				"Pass -o <file>, or redirect stdout to a file.",
			);
		process.stdout.write(content);
		return;
	}
	const written = await writeOutput(output, result, formats, url);
	succeed(
		{
			message: `Wrote ${written.length} file${written.length === 1 ? "" : "s"}.`,
			next: "Read the files, or run docsnap crawl for the whole site.",
		},
		{ url: result.finalUrl, files: written },
	);
}

// Where -o writes: into dir, as the one file -o names, or as a file per
// format named after the page.
type Output = { dir: string; file?: string };

// Writes each format the page has, as files named after the URL the reader
// asked for: a redirect is the server's choice, and must not choose which
// of the reader's files is replaced. Every file is checked again once its
// directory exists, so one made by someone else meanwhile is refused.
// Returns the files written.
async function writeOutput(
	output: Output,
	page: Page,
	formats: readonly Format[],
	requested: string,
): Promise<string[]> {
	const name = pageName(publicUrl(requested));
	const files = formats.flatMap((format) => {
		const content = formatPage(page, format);
		if (content === undefined) return [];
		const file =
			output.file ?? join(output.dir, `${name}${formatExtensions[format]}`);
		return [{ file, content }];
	});
	if (!files.length) return [];
	await mkdir(output.dir, { recursive: true });
	if (output.file) await assertOutputFile(output.file);
	else await assertOutputFolder(output.dir);
	for (const { file } of files) await assertReplaceableFile(file);
	for (const { file, content } of files) await replaceFile(file, content);
	return files.map(({ file }) => file);
}

// Writes a file through a temporary one beside it, renamed into place, so
// a symlink put at the path meanwhile is replaced, never followed.
async function replaceFile(file: string, content: string | Uint8Array) {
	const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
	await writeFile(temp, content, { flag: "wx" });
	try {
		await rename(temp, file);
	} catch (error) {
		await unlink(temp).catch(() => undefined);
		throw error;
	}
}

// Output a read cannot produce, or a path it may not write, fails before
// anything is fetched. One format and a path with an extension name a
// file; anything else names a directory, held to a crawl folder's rules.
// Returns where -o writes.
async function checkOutput(
	formats: readonly Format[],
	out: string | undefined,
	render: ReadFlags["render"],
): Promise<Output | undefined> {
	const capture = formats.find(isCaptureFormat);
	if (!out && formats.length > 1)
		throw new InputError(
			"Several formats need -o <dir>",
			"Pass one format, or -o with a directory.",
		);
	if (!out && capture)
		throw new InputError(`${capture} output needs -o <file>`);
	if (render === "never" && capture)
		throw new InputError(
			"Screenshots and PDFs need local Chrome; --render never forbids it",
			"Drop --render never.",
		);
	if (!out) return undefined;
	// Written where it was checked: the kernel follows a symlink before a
	// "..", so sub/../x as given need not be the x resolve checked.
	const path = resolve(out);
	if (formats.length === 1 && extname(out) !== "") {
		await assertOutputFile(out);
		return { dir: dirname(path), file: path };
	}
	await assertOutputFolder(out);
	return { dir: path };
}

function failRead(result: ReadFailure, flags: ReadFlags) {
	fail(
		{
			message: result.error,
			next: nextStep(result, flags.render),
			warnings: pageWarnings(result),
		},
		pageFailure(result, result),
	);
}

// What to try after a page failed to read.
function nextStep(result: ReadFailure, render: ReadFlags["render"]) {
	switch (result.failureKind) {
		case "app_shell":
			if ((render ?? "never") !== "never") break;
			return "Retry with --render to let local Chrome load the page.";
		case "blocked":
			return "The site refused automated access. Use its API, docs repository, or llms.txt instead.";
		case "unsupported":
			return "DocSnap reads web pages, documents, and data files; fetch this file with another tool.";
	}
	return "Inspect the source URL and reported failure.";
}

function hasItems<T>(items: T[] | undefined): items is [T, ...T[]] {
	return items !== undefined && items.length > 0;
}

// A file name for a page: the last path segment without its extension.
function pageName(url: string) {
	const path = new URL(url).pathname.replace(/\/+$/, "");
	const name =
		path
			.split("/")
			.pop()
			?.replace(/\.[^.]+$/, "") || "index";
	return name.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 120) || "page";
}
