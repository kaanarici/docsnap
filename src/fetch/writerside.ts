import { hashContent } from "../core/hash.ts";
import {
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "../core/json.ts";
import { awaitWithSignal } from "../core/parallel.ts";
import type { FetchResult, PipelineConfig } from "../core/types.ts";
import { emptyAppMountMarker } from "../extract/app-shell.ts";
import { requestPublicHttp } from "./transport.ts";

export type WritersideContext = {
	config: PipelineConfig;
	userAgent: string;
	cookie?: string;
	allowUrl?: (url: string) => boolean | Promise<boolean>;
	signal?: AbortSignal;
};

type HtmlPage = Extract<FetchResult, { ok: true; notModified?: false }>;

// JetBrains Writerside landing pages are empty app shells whose content
// lives in a topic JSON document: a title, a subtitle, and groups of links
// with descriptions. Rendering that JSON into the shell's mount lets the
// structured extractor read the page and discovery follow its links. Any
// other page comes back unchanged.
export async function applyWriterside(
	result: FetchResult,
	context: WritersideContext,
): Promise<FetchResult> {
	if (
		!result.ok ||
		result.notModified ||
		result.document ||
		!/html/i.test(result.contentType)
	) {
		return result;
	}
	context.signal?.throwIfAborted();
	const rendered = await renderTopic(result, context);
	return rendered ? { ...rendered, adapter: "writerside" } : result;
}

async function renderTopic(
	result: HtmlPage,
	context: WritersideContext,
): Promise<FetchResult | undefined> {
	{
		const html = result.body;
		const topicUrl = writersideTopicUrl(html, result.finalUrl);
		if (!topicUrl) return undefined;
		context.signal?.throwIfAborted();
		if (
			context.allowUrl &&
			!(await awaitWithSignal(
				Promise.resolve(context.allowUrl(topicUrl)),
				context.signal,
			))
		) {
			return undefined;
		}
		try {
			const remainingBytes = context.config.maxBytes - Buffer.byteLength(html);
			if (remainingBytes <= 0) return undefined;
			const headers: Record<string, string> = {
				accept: "application/json,text/plain;q=0.9,*/*;q=0.8",
				"user-agent": context.userAgent,
			};
			if (context.cookie) headers["cookie"] = context.cookie;
			const response = await requestPublicHttp(
				topicUrl,
				headers,
				context.config,
				context.signal
					? { signal: context.signal, maxBytes: remainingBytes }
					: { maxBytes: remainingBytes },
			);
			if (response.status < 200 || response.status > 299) return undefined;
			const topic = new TextDecoder().decode(response.body);
			const rendered = topicHtml(parseJsonValue(topic), result.finalUrl);
			if (!rendered) return undefined;
			const body = fillAppMount(html, rendered);
			if (Buffer.byteLength(body) > context.config.maxBytes) return undefined;
			return {
				...result,
				body,
				sourceHash: hashContent(topic),
				sourceUrl: topicUrl,
			};
		} catch {
			return undefined;
		}
	}
}

function writersideTopicUrl(html: string, base: string): string | undefined {
	if (
		!html.includes("data-topic") &&
		!html.includes("resources.jetbrains.com/writerside")
	)
		return undefined;
	const topic = html.match(
		/\bdata-topic\s*=\s*["']([^"']{1,300}\.json(?:\?[^"']*)?)["']/i,
	)?.[1];
	if (!topic) return undefined;
	try {
		const url = new URL(decodeAttribute(topic), base);
		if (url.origin !== new URL(base).origin) return undefined;
		url.hash = "";
		return url.href;
	} catch {
		return undefined;
	}
}

function topicHtml(json: JsonValue, base: string): string | undefined {
	if (!isJsonObject(json) || !isJsonString(json["title"])) return undefined;
	const sections: string[] = [];
	const group = (
		title: JsonValue | undefined,
		items: JsonValue | undefined,
	) => {
		if (!Array.isArray(items)) return;
		const entries = items.flatMap((item) => {
			if (!isJsonObject(item) || !isJsonString(item["title"])) return [];
			const label = escapeHtml(item["title"].trim());
			const href = isJsonString(item["url"])
				? absoluteHref(item["url"], base)
				: undefined;
			const description = isJsonString(item["description"])
				? `: ${escapeHtml(item["description"].trim())}`
				: "";
			return [
				`<li>${href ? `<a href="${href}">${label}</a>` : label}${description}</li>`,
			];
		});
		if (entries.length === 0) return;
		const heading =
			isJsonString(title) && title.trim()
				? `<h2>${escapeHtml(title.trim())}</h2>`
				: "";
		sections.push(`<section>${heading}<ul>${entries.join("")}</ul></section>`);
	};
	group(undefined, json["tips"]);
	for (const key of ["main", "highlighted"]) {
		const value = json[key];
		if (isJsonObject(value)) group(value["title"], value["data"]);
	}
	if (Array.isArray(json["groups"])) {
		for (const value of json["groups"]) {
			if (isJsonObject(value)) group(value["title"], value["data"]);
		}
	}
	if (sections.length === 0) return undefined;
	const subtitle = isJsonString(json["subtitle"])
		? `<p>${escapeHtml(json["subtitle"].trim())}</p>`
		: "";
	return `<main data-docsnap-writerside><h1>${escapeHtml(json["title"].trim())}</h1>${subtitle}${sections.join("")}</main>`;
}

// Puts the rendered content inside the empty app mount so the page no
// longer reads as a shell; falls back to the end of the body.
function fillAppMount(html: string, rendered: string): string {
	const filled = html.replace(emptyAppMountMarker, (mount) =>
		mount.replace(/<\/[a-z][\w:-]*\s*>$/i, (close) => `${rendered}${close}`),
	);
	if (filled !== html) return filled;
	const closed = html.replace(/<\/body\s*>/i, (close) => `${rendered}${close}`);
	return closed !== html ? closed : `${html}${rendered}`;
}

function absoluteHref(value: string, base: string): string | undefined {
	try {
		return escapeHtml(new URL(value, base).href);
	} catch {
		return undefined;
	}
}

function decodeAttribute(value: string): string {
	return value
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'");
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}
