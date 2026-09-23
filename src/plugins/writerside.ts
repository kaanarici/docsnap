import { hashContent } from "../core/hash.ts";
import {
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "../core/json.ts";
import { decodeEntities } from "../core/text.ts";
import type { FetchSuccess, Plugin, PluginContext } from "../core/types.ts";
import { emptyAppMountMarker } from "../extract/app-shell.ts";

// JetBrains Writerside landing pages are empty app shells whose content
// lives in a topic JSON document: a title, a subtitle, and groups of links
// with descriptions. Rendering that JSON into the shell's mount lets the
// structured extractor read the page and discovery follow its links. Any
// other page comes back unchanged.
export const writerside: Plugin = {
	name: "writerside",
	async afterFetch(result, context) {
		if (result.document || !/html/i.test(result.contentType)) return;
		return renderTopic(result, context);
	},
};

async function renderTopic(
	result: FetchSuccess,
	{ settings, fetch }: PluginContext,
): Promise<FetchSuccess | undefined> {
	const html = result.body;
	const topicUrl = writersideTopicUrl(html, result.finalUrl);
	if (!topicUrl) return undefined;
	const remainingBytes = settings.maxBytes - Buffer.byteLength(html);
	if (remainingBytes <= 0) return undefined;
	const response = await fetch(topicUrl, {
		accept: "application/json,text/plain;q=0.9,*/*;q=0.8",
		maxBytes: remainingBytes,
	});
	if (!response.ok || response.document) return undefined;
	const rendered = topicHtml(parseJsonValue(response.body), result.finalUrl);
	if (!rendered) return undefined;
	const body = fillAppMount(html, rendered);
	if (Buffer.byteLength(body) > settings.maxBytes) return undefined;
	return {
		...result,
		body,
		sourceHash: hashContent(response.body),
		sourceUrl: topicUrl,
	};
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
		const url = new URL(decodeEntities(topic), base);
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
			const label = Bun.escapeHTML(item["title"].trim());
			const href = isJsonString(item["url"])
				? absoluteHref(item["url"], base)
				: undefined;
			const description = isJsonString(item["description"])
				? `: ${Bun.escapeHTML(item["description"].trim())}`
				: "";
			return [
				`<li>${href ? `<a href="${href}">${label}</a>` : label}${description}</li>`,
			];
		});
		if (entries.length === 0) return;
		const heading =
			isJsonString(title) && title.trim()
				? `<h2>${Bun.escapeHTML(title.trim())}</h2>`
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
		? `<p>${Bun.escapeHTML(json["subtitle"].trim())}</p>`
		: "";
	return `<main data-docsnap-writerside><h1>${Bun.escapeHTML(json["title"].trim())}</h1>${subtitle}${sections.join("")}</main>`;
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
	const url = URL.parse(value, base);
	return url ? Bun.escapeHTML(url.href) : undefined;
}
