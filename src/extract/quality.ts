import { fencedLines, markdownLinkHrefs } from "../core/markdown.ts";
import { wordCount } from "../core/text.ts";

export function qualityReasons(markdown: string, title?: string) {
	const words = wordCount(markdown);
	const fences = fencedLines(markdown);
	const links = markdownLinkHrefs(markdown).length;
	const reasons: string[] = [];

	if (!title) reasons.push("missing title");
	if (words < 40) {
		reasons.push("thin content");
	}
	if (fences.unclosed) reasons.push("unbalanced code fences");
	if (
		isUsefulShortPage(markdown, words, links, fences.blocks, Boolean(title))
	) {
		const thin = reasons.indexOf("thin content");
		if (thin >= 0) reasons.splice(thin, 1);
	}
	return reasons;
}

export function isLowQuality(reasons: readonly string[]) {
	return (
		reasons.includes("thin content") || reasons.includes("truncated extraction")
	);
}

function isUsefulShortPage(
	markdown: string,
	words: number,
	links: number,
	codeBlocks: number,
	hasTitle: boolean,
) {
	return (
		(codeBlocks >= 1 && words >= 12 && markdown.length >= 160) ||
		(links >= 5 && words >= 8 && markdown.length >= 400) ||
		(links >= 1 &&
			words >= 14 &&
			markdown.length >= 170 &&
			/[.!?]\s/.test(markdown)) ||
		(hasTitle &&
			words >= 10 &&
			markdown.length >= 80 &&
			(links > 0 || /[.!?]/.test(markdown)))
	);
}
