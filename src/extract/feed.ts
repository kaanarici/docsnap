import { parseHTML } from "linkedom";
import { isRecord } from "../core/json.ts";
import { maxLinksPerPage } from "../core/limits.ts";
import { safeMarkdownDestination } from "../core/markdown.ts";
import type { FetchResult, FetchSuccess } from "../core/types.ts";
import { normalizeUrl } from "../core/url.ts";
import { validatePublicHttpUrl } from "../security/url.ts";
import { sourceFormat } from "./content.ts";
import { fileTitle } from "./data.ts";
import type { ExtractedBody } from "./page-record.ts";
import {
	collapseWhitespace,
	linkText,
	maxSerializeVisits,
	sanitizeText,
	walkText,
} from "./structured-fallback-shared.ts";

// RSS 2.0, Atom, RSS 1.0 (RDF), and JSON Feed, read into one shape: a feed
// and its entries in the order the feed lists them.
export type Feed = {
	format: "rss" | "atom" | "rdf" | "json";
	title?: string;
	description?: string;
	link?: string;
	updated?: string;
	entries: FeedEntry[];
};

export type FeedEntry = {
	title?: string;
	link?: string;
	id?: string;
	published?: string;
	updated?: string;
	author?: string;
	// Plain text, shortened: the entry's summary, or its content.
	summary?: string;
	categories?: string[];
	enclosure?: { url: string; type?: string; length?: number };
};

// Podcast feeds list every episode; a page lists this many.
const maxEntries = 500;
const maxSummaryChars = 600;

export function isFeedResponse(result: FetchResult): boolean {
	return (
		result.ok && !result.document && sourceFormat(result).format === "feed"
	);
}

// json is the body's value when format detection already parsed it.
export function parseFeed(
	result: FetchResult,
	json?: unknown,
): Feed | undefined {
	const text = result.body;
	const feed = /^\s*[[{]/.test(text)
		? jsonFeed(json ?? jsonValue(text))
		: xmlFeed(text);
	if (!feed) return undefined;
	for (const entry of feed.entries) {
		const link = entry.link && publicUrl(entry.link, result.finalUrl);
		if (link) entry.link = link;
		else delete entry.link;
		if (entry.enclosure) {
			const url = publicUrl(entry.enclosure.url, result.finalUrl);
			if (url) entry.enclosure.url = url;
			else delete entry.enclosure;
		}
	}
	const link = feed.link && publicUrl(feed.link, result.finalUrl);
	if (link) feed.link = link;
	else delete feed.link;
	return feed;
}

// The pages a feed's entries link to, for discovery.
export function feedLinks(result: FetchResult): string[] {
	const feed = parseFeed(result);
	return feed ? entryLinks(feed) : [];
}

export function entryLinks(feed: Feed): string[] {
	const links = new Set<string>();
	for (const entry of feed.entries) {
		const url = entry.link && normalizeUrl(entry.link);
		if (url) links.add(url);
		if (links.size >= maxLinksPerPage) break;
	}
	return [...links];
}

// The feed as Markdown, one section per entry, with the feed as data.
export function readFeed(feed: Feed, result: FetchSuccess): ExtractedBody {
	const title = feed.title || fileTitle(result.finalUrl);
	const blocks = [`# ${sanitizeText(title)}`];
	if (feed.description) blocks.push(paragraph(feed.description));
	for (const entry of feed.entries.slice(0, maxEntries)) {
		// An untitled entry, as microblogs post them, is headed by its date.
		const heading = linkText(entry.title || dateOf(entry) || "Untitled entry");
		blocks.push(
			entry.link
				? `## [${heading}](${safeMarkdownDestination(entry.link)})`
				: `## ${heading}`,
		);
		const byline = [entry.title && dateOf(entry), entry.author]
			.filter(Boolean)
			.join(" · ");
		if (byline) blocks.push(paragraph(byline));
		if (entry.summary) blocks.push(paragraph(entry.summary));
	}
	const extracted: ExtractedBody = {
		origin: "generated",
		markdown: blocks.join("\n\n"),
		title,
		data: { ...feed, entries: feed.entries.slice(0, maxEntries) },
	};
	if (feed.entries.length > maxEntries)
		extracted.warnings = [
			`feed lists ${feed.entries.length} entries; the page keeps the first ${maxEntries}`,
		];
	return extracted;
}

function dateOf(entry: FeedEntry) {
	return (entry.published ?? entry.updated)?.slice(0, 10);
}

// Feed text as one Markdown paragraph: a leading "#", "-", or "1." would
// otherwise turn it into a heading or a list.
function paragraph(text: string) {
	return sanitizeText(text)
		.replace(/^[#>+*-]/, "\\$&")
		.replace(/^(\d{1,9})([.)])/, "$1\\$2");
}

// Bun.XML's compact shape: an element is its text, or an object of
// "@attributes", "#text", and child elements (arrays when repeated).
type XmlValue = string | XmlElement;
type XmlElement = { [key: string]: XmlValue | XmlValue[] };

function xmlFeed(text: string): Feed | undefined {
	let document: Record<string, XmlValue>;
	try {
		document = Bun.XML.parse(text);
	} catch {
		return undefined;
	}
	const [name, root] = Object.entries(document)[0] ?? [];
	if (!name || root === undefined || typeof root === "string") return;
	const local = localName(name);
	if (local === "rss") {
		const channel = first(root, "channel");
		return typeof channel === "object"
			? rssFeed("rss", channel, all(channel, "item"))
			: undefined;
	}
	if (local === "feed") return atomFeed(root);
	if (local === "RDF") {
		// RSS 1.0 lists items beside the channel, not inside it.
		const channel = first(root, "channel");
		const items = all(root, "item");
		if (typeof channel !== "object" && items.length === 0) return;
		return rssFeed("rdf", typeof channel === "object" ? channel : {}, items);
	}
	return undefined;
}

function rssFeed(
	format: "rss" | "rdf",
	channel: XmlElement,
	items: XmlValue[],
): Feed {
	const feed: Feed = {
		format,
		entries: items.flatMap((item) =>
			typeof item === "object" ? [rssEntry(item)] : [],
		),
	};
	assign(feed, "title", plainText(textOf(first(channel, "title"))));
	assign(feed, "description", plainText(textOf(first(channel, "description"))));
	assign(feed, "link", textOf(first(channel, "link")) || hrefOf(channel));
	assign(
		feed,
		"updated",
		isoDate(
			textOf(first(channel, "lastBuildDate")) ||
				textOf(first(channel, "pubDate")) ||
				textOf(first(channel, "date")),
		),
	);
	return feed;
}

function rssEntry(item: XmlElement): FeedEntry {
	const entry: FeedEntry = {};
	const guid = first(item, "guid");
	const permalink =
		typeof guid === "object" && guid["@isPermaLink"] === "false"
			? undefined
			: textOf(guid);
	assign(entry, "title", plainText(textOf(first(item, "title"))));
	assign(
		entry,
		"link",
		textOf(first(item, "link")) ||
			hrefOf(item) ||
			(/^https?:\/\//.test(permalink ?? "") ? permalink : undefined),
	);
	assign(entry, "id", textOf(guid) || attribute(item, "rdf:about"));
	assign(
		entry,
		"published",
		isoDate(textOf(first(item, "pubDate")) || textOf(first(item, "date"))),
	);
	assign(
		entry,
		"author",
		plainText(textOf(first(item, "creator")) || textOf(first(item, "author"))),
	);
	assign(
		entry,
		"summary",
		summaryText(
			textOf(first(item, "description")) || textOf(first(item, "encoded")),
		),
	);
	const categories = [...all(item, "category"), ...all(item, "subject")]
		.map((value) => plainText(textOf(value)))
		.filter((value): value is string => Boolean(value));
	if (categories.length) entry.categories = categories;
	const enclosure = first(item, "enclosure");
	if (typeof enclosure === "object") {
		const url = attribute(enclosure, "url");
		if (url) entry.enclosure = enclosureOf(url, enclosure);
	}
	return entry;
}

function atomFeed(root: XmlElement): Feed {
	const feed: Feed = {
		format: "atom",
		entries: all(root, "entry").flatMap((entry) =>
			typeof entry === "object" ? [atomEntry(entry)] : [],
		),
	};
	assign(feed, "title", atomText(first(root, "title")));
	assign(feed, "description", atomText(first(root, "subtitle")));
	assign(feed, "link", hrefOf(root));
	assign(feed, "updated", isoDate(textOf(first(root, "updated"))));
	return feed;
}

function atomEntry(element: XmlElement): FeedEntry {
	const entry: FeedEntry = {};
	assign(entry, "title", atomText(first(element, "title")));
	assign(entry, "link", hrefOf(element));
	assign(entry, "id", textOf(first(element, "id")));
	assign(entry, "published", isoDate(textOf(first(element, "published"))));
	assign(entry, "updated", isoDate(textOf(first(element, "updated"))));
	const author = first(element, "author");
	assign(
		entry,
		"author",
		typeof author === "object"
			? plainText(textOf(first(author, "name")))
			: undefined,
	);
	const summary = first(element, "summary") ?? first(element, "content");
	assign(entry, "summary", shorten(atomText(summary)));
	const categories = all(element, "category")
		.map((value) => attribute(value, "term") ?? attribute(value, "label"))
		.filter((value): value is string => Boolean(value));
	if (categories.length) entry.categories = categories;
	const enclosure = all(element, "link").find(
		(link) => attribute(link, "rel") === "enclosure",
	);
	const url = enclosure && attribute(enclosure, "href");
	if (url && typeof enclosure === "object")
		entry.enclosure = enclosureOf(url, enclosure);
	return entry;
}

type JsonFeedItem = {
	id?: unknown;
	url?: unknown;
	external_url?: unknown;
	title?: unknown;
	content_html?: unknown;
	content_text?: unknown;
	summary?: unknown;
	date_published?: unknown;
	date_modified?: unknown;
	authors?: unknown;
	author?: unknown;
	tags?: unknown;
	attachments?: unknown;
};

function jsonValue(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function jsonFeed(value: unknown): Feed | undefined {
	if (
		!isRecord(value) ||
		typeof value["version"] !== "string" ||
		!value["version"].includes("jsonfeed.org/version/") ||
		!Array.isArray(value["items"])
	)
		return undefined;
	const feed: Feed = {
		format: "json",
		entries: value["items"].filter(isRecord).map(jsonEntry),
	};
	assign(feed, "title", string(value["title"]));
	assign(feed, "description", string(value["description"]));
	assign(feed, "link", string(value["home_page_url"]));
	return feed;
}

function jsonEntry(item: JsonFeedItem): FeedEntry {
	const entry: FeedEntry = {};
	assign(entry, "title", string(item.title));
	assign(entry, "link", string(item.url) ?? string(item.external_url));
	assign(entry, "id", string(item.id));
	assign(entry, "published", isoDate(string(item.date_published)));
	assign(entry, "updated", isoDate(string(item.date_modified)));
	const authors = Array.isArray(item.authors) ? item.authors : [item.author];
	assign(entry, "author", string(authors.find(isRecord)?.["name"]));
	const html = string(item.content_html);
	assign(
		entry,
		"summary",
		shorten(string(item.summary) ?? string(item.content_text)) ??
			summaryText(html),
	);
	if (Array.isArray(item.tags)) {
		const tags = item.tags.filter(
			(tag): tag is string => typeof tag === "string",
		);
		if (tags.length) entry.categories = tags;
	}
	const attachment = Array.isArray(item.attachments)
		? item.attachments.find(isRecord)
		: undefined;
	const url = string(attachment?.["url"]);
	if (url) {
		entry.enclosure = { url };
		const type = string(attachment?.["mime_type"]);
		if (type) entry.enclosure.type = type;
		const length = attachment?.["size_in_bytes"];
		if (typeof length === "number") entry.enclosure.length = length;
	}
	return entry;
}

// Child elements by name. Namespace prefixes vary between feeds (atom:link,
// dc:creator, content:encoded), so a name also matches by its local part
// when no child has it exactly.
function all(element: XmlElement, name: string): XmlValue[] {
	const exact = element[name];
	if (exact !== undefined) return Array.isArray(exact) ? exact : [exact];
	for (const [key, value] of Object.entries(element)) {
		if (key.startsWith("@") || key.startsWith("#")) continue;
		if (localName(key) === name) return Array.isArray(value) ? value : [value];
	}
	return [];
}

function first(element: XmlElement, name: string): XmlValue | undefined {
	return all(element, name)[0];
}

function localName(name: string) {
	return name.slice(name.indexOf(":") + 1);
}

function attribute(value: XmlValue | undefined, name: string) {
	if (typeof value !== "object") return undefined;
	const attr = value[`@${name}`];
	return typeof attr === "string" ? attr.trim() || undefined : undefined;
}

// An element's text: its own character data, or its descendants' text for
// inline XHTML content.
function textOf(value: XmlValue | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") return value.trim() || undefined;
	const own = value["#text"];
	if (typeof own === "string" && own.trim()) return own.trim();
	const parts = Object.entries(value)
		.filter(([key]) => !key.startsWith("@") && key !== "#text")
		.flatMap(([, child]) => (Array.isArray(child) ? child : [child]))
		.map(textOf)
		.filter(Boolean);
	return parts.join(" ") || undefined;
}

// The alternate (page) link of an Atom element, or an RSS item's atom:link.
function hrefOf(element: XmlElement): string | undefined {
	const links = all(element, "link").filter((link) => typeof link === "object");
	const page =
		links.find((link) =>
			["alternate", undefined].includes(attribute(link, "rel")),
		) ?? undefined;
	return attribute(page, "href");
}

// Atom text constructs say whether they hold HTML; RSS text is often HTML
// anyway, so it is read as HTML when it looks like markup.
function atomText(value: XmlValue | undefined) {
	const text = textOf(value);
	if (!text) return undefined;
	const type = attribute(value, "type");
	return type === "html" || type === "xhtml"
		? htmlText(text)
		: collapseWhitespace(text);
}

function plainText(value: string | undefined) {
	if (!value) return undefined;
	return /<[a-z/!]|&#?\w+;/i.test(value)
		? htmlText(value)
		: collapseWhitespace(value) || undefined;
}

function summaryText(value: string | undefined) {
	return shorten(plainText(value));
}

function htmlText(html: string): string | undefined {
	const { document } = parseHTML(
		`<!doctype html><html><body>${html}</body></html>`,
	);
	const { parts } = walkText(document.body, {
		maxVisits: maxSerializeVisits,
		collectChars: maxSummaryChars * 4,
	});
	return (
		collapseWhitespace(parts.join(" ")).replace(/\s+([,.;:!?])/g, "$1") ||
		undefined
	);
}

function shorten(value: string | undefined) {
	if (!value || value.length <= maxSummaryChars) return value;
	const cut = value.lastIndexOf(" ", maxSummaryChars);
	return `${value.slice(0, cut > maxSummaryChars / 2 ? cut : maxSummaryChars)}…`;
}

function isoDate(value: string | undefined) {
	if (!value) return undefined;
	const time = Date.parse(value);
	return Number.isNaN(time) ? value : new Date(time).toISOString();
}

function enclosureOf(url: string, element: XmlValue) {
	const enclosure: NonNullable<FeedEntry["enclosure"]> = { url };
	const type = attribute(element, "type");
	if (type) enclosure.type = type;
	const length = Number(attribute(element, "length"));
	if (Number.isSafeInteger(length) && length > 0) enclosure.length = length;
	return enclosure;
}

function publicUrl(raw: string, base: string) {
	try {
		const url = new URL(raw.trim(), base).href;
		return validatePublicHttpUrl(url) ? undefined : url;
	} catch {
		return undefined;
	}
}

// Sets a field only when it has a value, as exactOptionalPropertyTypes asks.
function assign<T, K extends keyof T>(
	target: T,
	key: K,
	value: T[K] | undefined,
) {
	if (value !== undefined && value !== "") target[key] = value;
}

function string(value: unknown) {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
