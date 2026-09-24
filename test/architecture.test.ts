import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// Each layer may import only the layers below it. Moving a module up or
// down this list is an architectural decision; the test makes it visible.
const layers = [
	["core"], // types, errors, URLs, Markdown, locks: no DocSnap imports
	["security"], // which addresses are public
	["fetch"], // HTTP: transport, redirects, robots.txt
	["extract"], // bytes to Markdown: HTML, documents, data, feeds, images
	["render", "discover"], // Chrome; finding pages. Neither uses the other.
	["plugins"], // site-specific fetch and extract hooks
	["settings"], // resolving the options every entry point takes
	["read"], // one URL to one page
	["crawl"], // pages under a scope
	["write"], // formats and folders
	["archive"], // git history of crawled sites
	["command"], // the command-line grammar the CLI and scheduled jobs share
	["schedule"], // launchd jobs that run the archive command
	["cli"], // the executable
	["index"], // the library
] as const;

const src = join(import.meta.dir, "..", "src");
const rank = new Map<string, number>(
	layers.flatMap((names, index) => names.map((name) => [name, index])),
);

function layerOf(file: string) {
	const [first = ""] = relative(src, file).split("/");
	return first.replace(/\.ts$/, "");
}

function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sources(path);
		return path.endsWith(".ts") ? [path] : [];
	});
}

function imports(file: string) {
	const text = readFileSync(file, "utf8");
	return [...text.matchAll(/(?:from|import\()\s*"(\.{1,2}\/[^"]+)"/g)]
		.map((match) => resolve(dirname(file), match[1]!))
		.filter((target) => target.startsWith(src));
}

test("every module sits in a known layer", () => {
	const unknown = sources(src)
		.map(layerOf)
		.filter((layer) => !rank.has(layer));
	expect([...new Set(unknown)]).toEqual([]);
});

test("layers import only the layers below them", () => {
	const violations: string[] = [];
	for (const file of sources(src)) {
		const from = layerOf(file);
		for (const target of imports(file)) {
			const to = layerOf(target);
			if (to === from) continue;
			if ((rank.get(to) ?? -1) >= (rank.get(from) ?? -1))
				violations.push(
					`${relative(src, file)} imports ${relative(src, target)}`,
				);
		}
	}
	expect(violations).toEqual([]);
});

test("no module imports itself back through others", () => {
	const graph = new Map(sources(src).map((file) => [file, imports(file)]));
	const cycles: string[] = [];
	const state = new Map<string, "open" | "done">();
	const visit = (file: string, path: string[]) => {
		if (state.get(file) === "done") return;
		if (state.get(file) === "open") {
			const start = path.indexOf(file);
			cycles.push(
				[...path.slice(start), file].map((f) => relative(src, f)).join(" -> "),
			);
			return;
		}
		state.set(file, "open");
		for (const next of graph.get(file) ?? []) visit(next, [...path, file]);
		state.set(file, "done");
	};
	for (const file of graph.keys()) visit(file, []);
	expect(cycles).toEqual([]);
});
