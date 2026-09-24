import { errorMessage } from "../core/errors.ts";
import type { JsonValue } from "../core/json.ts";
import { maxLinksPerPage } from "../core/limits.ts";
import type {
	FetchedUrl,
	FetchSuccess,
	PageRecord,
	PageResources,
	Plugin,
	PluginContext,
	PluginFailure,
	PluginPage,
} from "../core/types.ts";
import { type DetectedFormat, sourceFormat } from "./content.ts";
import { type DataFormat, readData } from "./data.ts";
import { extractDocument } from "./document.ts";
import { entryLinks, parseFeed, readFeed } from "./feed.ts";
import { documentTitle, parseDocument, readHtml, readJsonLd } from "./html.ts";
import type { OcrOptions } from "./image.ts";
import { discoverPageResources, textResources } from "./links.ts";
import { readNotebook } from "./notebook.ts";
import {
	type ExtractedBody,
	failedRecord,
	recordFromExtracted,
} from "./page-record.ts";
import { readSvg } from "./svg.ts";
import { readCode, readMarkdown } from "./text.ts";

export type ExtractionOptions = OcrOptions & {
	// Why the page is read. A read takes whatever the URL holds, such as a
	// partial PDF with a warning. A crawl keeps only whole content pages.
	// Extraction without a purpose behaves as for a crawl.
	purpose?: "read" | "crawl";
	fragment?: string;
	plugins?: { list: readonly Plugin[]; context: PluginContext };
};

// A page read from a response, and what else it leads to: its navigation,
// its rel=next page, a feed's entries.
export type ExtractedPage = { record: PageRecord; resources: PageResources };

export async function extractPage(
	input: FetchedUrl,
	options: ExtractionOptions = {},
): Promise<ExtractedPage> {
	const { result, source, wasSeed } = input;
	if (!result.ok)
		return leadingNowhere(
			failedRecord(result, source, result.error, result.failureKind, wasSeed),
		);
	try {
		if (result.document) {
			if (options.fragment !== undefined)
				throw new Error("Fragment selection requires source HTML");
			return leadingNowhere(
				await extractDocument(input, {
					partial: options.purpose === "read",
					ocr: options.ocr,
					signal: options.signal,
				}),
			);
		}
		return await readText({ input, result, options });
	} catch (error) {
		return leadingNowhere(extractFailure(input, error));
	}
}

// A page that leads nowhere beyond its own links: a failure, which has
// none, or a document, which discovery does not read.
function leadingNowhere(record: PageRecord): ExtractedPage {
	return { record, resources: { links: [] } };
}

function extractFailure(
	{ result, source, wasSeed }: FetchedUrl,
	error: unknown,
) {
	return failedRecord(result, source, errorMessage(error), "extract", wasSeed);
}

// A decoded text response on its way to a page.
type TextSource = {
	input: FetchedUrl;
	result: FetchSuccess;
	options: ExtractionOptions;
};

// A text response parsed in its format. Plugins see it first, then
// discovery; reading comes last, since it may change the HTML document.
type ParsedSource = {
	document?: Document;
	jsonLd?: JsonValue[];
	resources(): PageResources;
	read(): PageRecord | Promise<PageRecord>;
};

async function readText(source: TextSource): Promise<ExtractedPage> {
	const { input, result, options } = source;
	const detected = sourceFormat(result);
	if (options.fragment !== undefined && detected.format !== "html")
		throw new Error(
			"Fragment selection requires source HTML; Markdown heading IDs are not source fragments",
		);
	const parsed = parseSource(source, detected);
	const plugged = await pluginExtract(result, parsed.document, options.plugins);
	// A fragment is read alone, and leads nowhere else.
	const resources =
		options.fragment === undefined ? parsed.resources() : { links: [] };
	try {
		const record = plugged.page
			? pluginRecord(source, plugged.page, parsed)
			: await parsed.read();
		return {
			record: withPluginFailures(
				withLinks(record, resources),
				plugged.failures,
			),
			resources,
		};
	} catch (error) {
		// What discovery found still leads on when reading the page fails.
		return { record: extractFailure(input, error), resources };
	}
}

// The reader for each format. Adding a format adds its reader here.
function parseSource(
	source: TextSource,
	{ format, json }: DetectedFormat,
): ParsedSource {
	switch (format) {
		case "html":
			return htmlSource(source);
		case "feed":
			return feedSource(source, json);
		case "markdown":
			return textSource(source, markdownPage);
		case "code":
			return textSource(source, codePage);
		case "notebook":
			return textSource(source, notebookPage);
		case "svg":
			return textSource(source, svgPage);
		case "json":
			return textSource(source, dataPage("json", json));
		case "jsonl":
		case "yaml":
		case "toml":
		case "xml":
			return textSource(source, dataPage(format));
	}
}

// An HTML page parses once. Plugins and discovery read the document before
// extraction removes its scripts and hidden elements.
function htmlSource({ input, result, options }: TextSource): ParsedSource {
	const document = parseDocument(result.body);
	const jsonLd = readJsonLd(document);
	return {
		document,
		jsonLd,
		resources: () =>
			discoverPageResources(result.body, result.finalUrl, false, document),
		read: () => readHtml(input, document, jsonLd, options.fragment),
	};
}

// A feed parses once, for its entry links and its page. A crawl follows
// the entries; only a read keeps the feed itself as a page.
function feedSource(source: TextSource, json: unknown): ParsedSource {
	const { input, result, options } = source;
	const feed = parseFeed(result, json);
	// A feed that does not parse as one is still XML or JSON, and has no
	// entries to lead to.
	if (!feed)
		return {
			resources: () => ({ links: [] }),
			read: () =>
				dataPage(/^\s*</.test(result.body) ? "xml" : "json", json)(source),
		};
	return {
		resources: () => ({ links: entryLinks(feed) }),
		read: () =>
			options.purpose === "read"
				? recordFromExtracted(input, readFeed(feed, result), "feed")
				: failedRecord(
						result,
						input.source,
						"feed resource, not a content page",
						"empty",
						input.wasSeed,
					),
	};
}

type PageReader = (source: TextSource) => PageRecord;

// A source read straight from its text, with no parsed form to share.
// Discovery reads its text too, never its markup: a Markdown file with
// inline HTML is still Markdown.
function textSource(source: TextSource, read: PageReader): ParsedSource {
	return {
		resources: () => textResources(source.result),
		read: () => read(source),
	};
}

const markdownPage: PageReader = ({ input, result }) =>
	recordFromExtracted(input, readMarkdown(result), "markdown");

const codePage: PageReader = ({ input, result }) =>
	recordFromExtracted(input, readCode(result), "markdown");

const dataPage =
	(format: DataFormat, json?: unknown): PageReader =>
	({ input, result }) =>
		recordFromExtracted(input, readData(format, result, json), "data");

// A notebook or SVG that does not parse as one is still JSON or XML.
const notebookPage: PageReader = (source) => {
	const notebook = readNotebook(source.result);
	return notebook
		? recordFromExtracted(source.input, notebook, "markdown")
		: dataPage("json")(source);
};

const svgPage: PageReader = (source) => {
	const svg = readSvg(source.result);
	return svg
		? recordFromExtracted(source.input, svg, "image")
		: dataPage("xml")(source);
};

type PluginExtraction = { name: string; page: PluginPage };

// The first plugin that recognizes the response extracts it. One that
// throws is recorded and passed over, as if it had declined.
async function pluginExtract(
	result: FetchSuccess,
	document: Document | undefined,
	plugins: ExtractionOptions["plugins"],
): Promise<{ page?: PluginExtraction; failures: PluginFailure[] }> {
	const failures: PluginFailure[] = [];
	if (!plugins) return { failures };
	const { list, context } = plugins;
	const { signal } = context.settings;
	for (const plugin of list) {
		if (!plugin.extract) continue;
		signal?.throwIfAborted();
		try {
			const page = await plugin.extract(
				document ? { result, document } : { result },
				context,
			);
			if (page) return { page: { name: plugin.name, page }, failures };
		} catch (error) {
			signal?.throwIfAborted();
			failures.push({
				plugin: plugin.name,
				hook: "extract",
				error: errorMessage(error),
			});
		}
	}
	return { failures };
}

function withPluginFailures(
	record: PageRecord,
	failures: PluginFailure[],
): PageRecord {
	if (!failures.length) return record;
	return {
		...record,
		pluginFailures: [...(record.pluginFailures ?? []), ...failures],
	};
}

// A plugin's page, titled by the source page when the plugin names none.
function pluginRecord(
	{ input }: TextSource,
	{ name, page }: PluginExtraction,
	{ document, jsonLd = [] }: ParsedSource,
): PageRecord {
	const extracted: ExtractedBody = {
		origin: "plugin",
		markdown: page.markdown,
		plugin: name,
		jsonLd,
	};
	const title = page.title ?? (document && documentTitle(document));
	if (title) extracted.title = title;
	if (page.data !== undefined) extracted.data = page.data;
	return recordFromExtracted(
		input,
		extracted,
		document ? "article-html" : "markdown",
	);
}

// A page links to what its Markdown links to, then to what discovery found
// beyond it, up to the manifest bound.
function withLinks(record: PageRecord, resources: PageResources): PageRecord {
	if (record.ok) {
		const merged = [...new Set([...record.links, ...resources.links])];
		if (resources.truncated || merged.length > maxLinksPerPage)
			record.linksTruncated = true;
		record.links = merged.slice(0, maxLinksPerPage);
	}
	return record;
}
