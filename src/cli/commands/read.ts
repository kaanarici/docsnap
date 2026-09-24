import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { ReadFlags } from "../../command/args.ts";
import { InputError } from "../../core/errors.ts";
import type { ReadFailure } from "../../core/types.ts";
import { captureWarnings, pageWarnings } from "../../read/page.ts";
import { read } from "../../read/read.ts";
import {
	binaryFormats,
	type Format,
	formatExtensions,
	formatPage,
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
	checkOutput(formats, out, options.render);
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
		if (!out && formats.length === 1 && formats[0] === "json") {
			process.stdout.write(`${JSON.stringify(pageJson(result))}\n`);
			process.exitCode = 1;
			return;
		}
		return failRead(result, flags);
	}
	// A screenshot or PDF that could not be captured fails the read, and
	// says why.
	const uncaptured = formats.filter(
		(format) =>
			binaryFormats.has(format) && formatPage(result, format) === undefined,
	);
	if (uncaptured.length)
		throw new Error(
			captureWarnings(result.captureErrors)[0] ??
				`No ${uncaptured.join(" or ")} was captured`,
		);
	process.stderr.write(
		`${JSON.stringify({
			contentTrust: result.contentTrust,
			sourceUrl: result.sourceUrl ?? result.finalUrl,
			...(result.title ? { title: result.title } : {}),
			warnings: [...result.qualityReasons, ...pageWarnings(result)],
			...(result.selection ? { selection: result.selection } : {}),
		})}\n`,
	);
	if (!out) {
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
	const single = formats.length === 1 && extname(out) !== "";
	if (!single) await mkdir(out, { recursive: true });
	const outputs = formats.flatMap((format) => {
		const content = formatPage(result, format);
		if (content === undefined) return [];
		const file = single
			? out
			: join(out, `${pageName(result.finalUrl)}${formatExtensions[format]}`);
		return [{ file, content }];
	});
	// Every path is checked before any is written.
	for (const { file } of outputs)
		if ((await lstat(file).catch(() => undefined))?.isSymbolicLink())
			throw new InputError(
				`Refusing to write through the symlink ${file}`,
				"Pass -o a path that is not a symlink.",
			);
	for (const { file, content } of outputs) await replaceFile(file, content);
	const written = outputs.map(({ file }) => file);
	succeed(
		{
			message: `Wrote ${written.length} file${written.length === 1 ? "" : "s"}.`,
			next: "Read the files, or run docsnap crawl for the whole site.",
		},
		{ url: result.finalUrl, files: written },
	);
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

// Output a read cannot produce fails before anything is fetched.
function checkOutput(
	formats: readonly Format[],
	out: string | undefined,
	render: ReadFlags["render"],
) {
	const binary = formats.find((format) => binaryFormats.has(format));
	if (!out && formats.length > 1)
		throw new InputError(
			"Several formats need -o <dir>",
			"Pass one format, or -o with a directory.",
		);
	if (!out && binary) throw new InputError(`${binary} output needs -o <file>`);
	if (render === "never" && binary)
		throw new InputError(
			"Screenshots and PDFs need local Chrome; --render never forbids it",
			"Drop --render never.",
		);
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
