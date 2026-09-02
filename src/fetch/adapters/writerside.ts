import {
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "../../core/json.ts";
import { awaitWithSignal } from "../../core/parallel.ts";
import { maxPublicUrlChars } from "../../security/url.ts";
import { requestPublicHttp } from "../transport.ts";
import type { SiteAdapter } from "./index.ts";

const maxTopicNodes = 20_000;

// JetBrains Writerside pages load their body from a topic JSON document.
// Fetching it and appending its links as a nav keeps discovery and
// extraction working on the static HTML.
export const writersideAdapter: SiteAdapter = {
	name: "writerside",
	async apply(result, context) {
		if (!result.ok || result.notModified) return undefined;
		const html = result.body;
		const base = result.finalUrl;
		const topicUrl = writersideTopicUrl(html, base);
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
		context.signal?.throwIfAborted();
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
			const topic = new TextDecoder().decode(response.body).trim();
			if (!topic) return undefined;
			const enriched = `${html}\n${writersideNav(topic, base)}<script type="application/json" id="__DOCSNAP_WRITERSIDE_TOPIC__">${safeScriptJson(topic)}</script>`;
			if (Buffer.byteLength(enriched) > context.config.maxBytes)
				return undefined;
			return { ...result, body: enriched };
		} catch {
			return undefined;
		}
	},
};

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

function decodeAttribute(value: string): string {
	return value
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'");
}

function writersideNav(topic: string, base: string): string {
	const links = writersideLinks(topic, base);
	if (links.length === 0) return "";
	return `<nav data-docsnap-writerside>${links
		.map((href) => `<a href="${escapeHtml(href)}">${escapeHtml(href)}</a>`)
		.join("")}</nav>`;
}

function writersideLinks(topic: string, base: string): string[] {
	let json: JsonValue;
	try {
		json = parseJsonValue(topic);
	} catch {
		return [];
	}
	const origin = new URL(base).origin;
	const out = new Set<string>();
	const pending: JsonValue[] = [json];
	let visited = 0;
	while (pending.length && visited++ < maxTopicNodes && out.size < 200) {
		const value = pending.pop()!;
		if (Array.isArray(value)) {
			const count = Math.min(
				value.length,
				maxTopicNodes - visited - pending.length,
			);
			for (let index = count - 1; index >= 0; index--) {
				pending.push(value[index]!);
			}
			continue;
		}
		if (!isJsonObject(value)) continue;
		const record = value;
		if (isJsonString(record["url"])) {
			try {
				const url = new URL(record["url"], base);
				if (url.origin === origin && url.href.length <= maxPublicUrlChars) {
					url.hash = "";
					out.add(url.href);
				}
			} catch {}
		}
		for (const key in record) {
			if (pending.length + visited >= maxTopicNodes) break;
			pending.push(record[key]!);
		}
	}
	return [...out];
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function safeScriptJson(value: string): string {
	return value.replace(/<\/script/gi, "<\\/script");
}
