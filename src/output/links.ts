import { posix } from "node:path";
import { replaceMarkdownLinks } from "../core/markdown.ts";
import type { PathedPage } from "../core/types.ts";
import { urlWithoutFragment } from "../core/url.ts";
import { relativeMarkdownLink } from "./paths.ts";

// Rewrites links to pages in this corpus as relative paths. contentHash is
// left untouched: it identifies the extracted Markdown, not the corpus layout.
// priorUrls maps output paths from an earlier run to their source URLs so a
// reused page whose neighbour left the corpus points back at the web.
// Every page of a run is rewritten against the same map.
const outputPathSets = new WeakMap<Map<string, string>, Set<string>>();

export function rewriteLocalLinks(
	record: PathedPage,
	map: Map<string, string>,
	priorUrls: Map<string, string> = new Map(),
): PathedPage {
	let outputPaths = outputPathSets.get(map);
	if (!outputPaths) {
		outputPaths = new Set(map.values());
		outputPathSets.set(map, outputPaths);
	}
	const markdown = rewriteMarkdown(record, map, outputPaths, priorUrls).trim();
	return { ...record, markdown };
}

function rewriteMarkdown(
	record: PathedPage,
	map: Map<string, string>,
	outputPaths: Set<string>,
	priorUrls: Map<string, string>,
): string {
	const fromPath = record.outputPath;
	return replaceMarkdownLinks(record.markdown, (link) => {
		const { text, href, suffix } = link;
		try {
			const local = localOutputPath(href, fromPath);
			if (local !== undefined && outputPaths.has(local)) {
				return isHeadingLeadLink(record.markdown, link.start)
					? text
					: undefined;
			}
			if (local !== undefined && priorUrls.has(local)) {
				const fragment = href.includes("#")
					? href.slice(href.indexOf("#"))
					: "";
				return `[${text}](${priorUrls.get(local)}${fragment}${suffix})`;
			}
			const resolved = new URL(href, record.finalUrl);
			const path = map.get(urlWithoutFragment(href, record.finalUrl));
			if (!path) {
				const http =
					resolved.protocol === "http:" || resolved.protocol === "https:";
				return isRelativeHref(href) && http
					? `[${text}](${resolved.href}${suffix})`
					: undefined;
			}
			if (isHeadingLeadLink(record.markdown, link.start)) return text;
			const relative = relativeMarkdownLink(fromPath, path);
			return `[${text}](${relative}${resolved.hash}${suffix})`;
		} catch {
			return undefined;
		}
	});
}

function isHeadingLeadLink(markdown: string, linkStart: number): boolean {
	const lineStart = markdown.lastIndexOf("\n", linkStart - 1) + 1;
	const prefix = markdown.slice(lineStart, linkStart);
	return /^\s{0,3}#{1,6}\s+$/.test(prefix);
}

function localOutputPath(href: string, fromPath: string): string | undefined {
	if (!isRelativeHref(href)) return undefined;
	const path = href.split(/[?#]/, 1)[0];
	if (!path) return undefined;
	const dir = fromPath.includes("/")
		? fromPath.slice(0, fromPath.lastIndexOf("/") + 1)
		: "";
	const normalized = posix.normalize(posix.join(dir, path));
	return normalized.startsWith("../") ? undefined : normalized;
}

function isRelativeHref(href: string): boolean {
	return !URL.canParse(href);
}
