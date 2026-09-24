import type { FetchSuccess } from "../core/types.ts";
import { languageForPath, languageFromContentType } from "./content.ts";
import { fenced, fileTitle } from "./data.ts";
import type { ExtractedBody } from "./page-record.ts";
import { maxOutputChars, sanitizeText } from "./structured-fallback-shared.ts";
import { titleFromMarkdown } from "./title.ts";

// A Markdown file reads as written, up to the output bound.
export function readMarkdown(result: FetchSuccess): ExtractedBody {
	const body = result.body.trim();
	const truncated = body.length > maxOutputChars;
	const markdown = truncated ? body.slice(0, maxOutputChars) : body;
	const title = titleFromMarkdown(markdown, new URL(result.finalUrl).pathname);
	const extracted: ExtractedBody = { origin: "markdown", markdown };
	if (title) extracted.title = title;
	if (truncated) extracted.truncated = true;
	return extracted;
}

// Source code reads as one fenced block in its language.
export function readCode(result: FetchSuccess): ExtractedBody {
	const title = fileTitle(result.finalUrl);
	const language =
		languageForPath(new URL(result.finalUrl).pathname) ||
		languageFromContentType(result.contentType);
	const body = fenced(result.body, language);
	const extracted: ExtractedBody = {
		origin: "code",
		markdown: `# ${sanitizeText(title)}\n\n${body.markdown}`,
		title,
	};
	if (body.truncated) extracted.truncated = true;
	return extracted;
}
