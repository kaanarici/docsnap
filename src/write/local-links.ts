import { readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { identityKeys, unambiguousIndex } from "../core/identity.ts";
import { replaceMarkdownLinks } from "../core/markdown.ts";
import type { FolderIndex } from "./layout.ts";

// Points links between a folder's pages at their Markdown files, in the
// staged Markdown, once every page's path is known. Other links stay
// absolute, as extraction left them.
export async function linkStaged(
	staging: string,
	// Each staged file: its name in staging, and its path in the folder.
	staged: ReadonlyArray<readonly [string, string]>,
	index: FolderIndex,
): Promise<void> {
	const targets = unambiguousIndex(
		index.pages.flatMap((entry) => {
			const file = entry.files.find((name) => name.endsWith(".md"));
			return file
				? identityKeys({ url: entry.url }).map((key) => [key, file] as const)
				: [];
		}),
	);
	if (targets.size === 0) return;
	const origins = new Set(
		index.pages.map((entry) => new URL(entry.url).origin),
	);
	// Pages share their navigation, so most links repeat across the folder.
	const found = new Map<string, string | null>();
	const lookup = (url: string) => {
		let target = found.get(url);
		if (target === undefined) {
			target = null;
			if (origins.has(url.slice(0, url.indexOf("/", 8))))
				try {
					for (const key of identityKeys({ url })) {
						target = targets.get(key) ?? null;
						if (target) break;
					}
				} catch {}
			found.set(url, target);
		}
		return target ?? undefined;
	};
	for (const [name, file] of staged) {
		if (!file.endsWith(".md")) continue;
		const path = join(staging, name);
		const markdown = await readFile(path, "utf8");
		const linked = localLinks(markdown, file, lookup);
		if (linked !== markdown) await writeFile(path, linked);
	}
}

// Rewrites links whose URL lookup finds a Markdown file in the folder as
// relative paths to it; lookup maps an absolute URL to a folder file.
export function localLinks(
	markdown: string,
	from: string,
	lookup: (url: string) => string | undefined,
): string {
	if (!markdown.includes("](")) return markdown;
	return replaceMarkdownLinks(markdown, (link) => {
		// Images are not pages.
		if (markdown[link.start - 1] === "!") return undefined;
		const hash = link.href.indexOf("#");
		const bare = hash < 0 ? link.href : link.href.slice(0, hash);
		const fragment = hash < 0 ? "" : link.href.slice(hash);
		if (!/^https?:\/\//i.test(bare)) return undefined;
		const target = lookup(bare);
		if (!target) return undefined;
		const destination =
			target === from
				? fragment || undefined
				: `${posix.relative(posix.dirname(from), target)}${fragment}`;
		return destination && `[${link.text}](${destination}${link.suffix})`;
	});
}
