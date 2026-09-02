import { stripCompleteHtmlElement } from "../core/text.ts";
import type { FetchResult } from "../core/types.ts";

// Follows <meta http-equiv="refresh"> the way a browser would.
export function refreshUrl(result: FetchResult): string | undefined {
	if (!result.ok || !/html/i.test(result.contentType)) return undefined;
	const html = stripCompleteHtmlElement(
		result.body.slice(0, 131_072),
		"noscript",
	);
	const match = html.match(
		/<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh\s*["']?[^>]*>/i,
	);
	const content = match?.[0].match(
		/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
	);
	const target = refreshTarget(content?.[1] ?? content?.[2] ?? content?.[3]);
	if (!target) return undefined;
	try {
		const url = new URL(target.replace(/^['"]|['"]$/g, ""), result.finalUrl);
		url.hash = "";
		return url.href;
	} catch {
		return undefined;
	}
}

function refreshTarget(content: string | undefined): string | undefined {
	const explicit = content?.match(/(?:^|;)\s*url\s*=\s*(.+)\s*$/i)?.[1];
	if (explicit?.trim()) return explicit.trim();
	const implicit = content?.split(";").slice(1).join(";").trim();
	return implicit || undefined;
}
