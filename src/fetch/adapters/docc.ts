import { hashContent } from "../../core/hash.ts";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "../../core/json.ts";
import type { FetchResult } from "../../core/types.ts";
import { requestPublicHttp } from "../transport.ts";
import type { AdapterContext, SiteAdapter } from "./index.ts";

const maxNodes = 50_000;

// DocC (Apple Developer Documentation and docc-hosted sites) serves an empty
// app shell; the page content lives in a render JSON document beside it.
export const doccAdapter: SiteAdapter = {
	name: "docc",
	async apply(result, context) {
		if (!result.ok || result.notModified || !isDoccShell(result.body)) {
			return undefined;
		}
		const page = new URL(result.finalUrl);
		for (const dataUrl of doccDataUrls(page)) {
			if (context.allowUrl && !(await context.allowUrl(dataUrl))) continue;
			const document = await fetchDoccJson(dataUrl, context);
			if (!document) continue;
			const markdown = renderDoccPage(document.json, page);
			if (!markdown) continue;
			const { etag: _etag, lastModified: _lastModified, ...rest } = result;
			const replaced: FetchResult = {
				...rest,
				body: markdown,
				contentType: "text/markdown; charset=utf-8",
				sourceHash: hashContent(document.text),
				sourceUrl: dataUrl,
			};
			return replaced;
		}
		return undefined;
	},
};

function isDoccShell(html: string) {
	return (
		/<div\b[^>]*\bid=["']app["']/i.test(html) &&
		/\/(?:tutorials\/)?js\/(?:chunk-vendors|index|documentation-topic)[\w.-]*\.js/i.test(
			html,
		)
	);
}

function doccDataUrls(page: URL): string[] {
	const path = page.pathname.replace(/\/+$/, "").toLowerCase();
	if (!/^\/(?:documentation|tutorials)\//.test(path)) return [];
	return [
		`${page.origin}/tutorials/data${path}.json`,
		`${page.origin}/data${path}.json`,
	];
}

async function fetchDoccJson(
	url: string,
	context: AdapterContext,
): Promise<{ json: JsonObject; text: string } | undefined> {
	try {
		const headers: Record<string, string> = {
			accept: "application/json,*/*;q=0.8",
			"user-agent": context.userAgent,
		};
		if (context.cookie) headers["cookie"] = context.cookie;
		const response = await requestPublicHttp(url, headers, context.config, {
			...(context.signal ? { signal: context.signal } : {}),
			maxBytes: context.config.maxBytes,
		});
		if (response.status < 200 || response.status > 299) return undefined;
		const text = new TextDecoder().decode(response.body);
		const json = parseJsonValue(text);
		if (
			!isJsonObject(json) ||
			(!isJsonObject(json["metadata"]) &&
				!Array.isArray(json["primaryContentSections"]))
		) {
			return undefined;
		}
		return { json, text };
	} catch {
		return undefined;
	}
}

type Renderer = {
	page: URL;
	references: JsonObject;
	nodes: number;
};

function renderDoccPage(json: JsonObject, page: URL): string {
	const renderer: Renderer = {
		page,
		references: isJsonObject(json["references"]) ? json["references"] : {},
		nodes: 0,
	};
	const parts: string[] = [];
	const metadata = isJsonObject(json["metadata"]) ? json["metadata"] : {};
	if (isJsonString(metadata["roleHeading"])) {
		parts.push(`**${metadata["roleHeading"]}**`);
	}
	if (isJsonString(metadata["title"])) parts.push(`# ${metadata["title"]}`);
	const abstract = inline(json["abstract"], renderer);
	if (abstract) parts.push(abstract);
	for (const section of arrayOf(json["primaryContentSections"])) {
		if (isJsonObject(section)) parts.push(...primarySection(section, renderer));
	}
	const groups: Array<[string, string]> = [
		["topicSections", "Topics"],
		["relationshipsSections", "Relationships"],
		["seeAlsoSections", "See Also"],
	];
	for (const [key, heading] of groups) {
		const sections = arrayOf(json[key]).filter(isJsonObject);
		if (sections.length === 0) continue;
		parts.push(`## ${heading}`);
		for (const section of sections) {
			if (isJsonString(section["title"])) parts.push(`### ${section["title"]}`);
			const items = referenceList(section["identifiers"], renderer);
			if (items) parts.push(items);
		}
	}
	return parts.filter(Boolean).join("\n\n").trim();
}

function primarySection(section: JsonObject, renderer: Renderer): string[] {
	const kind = isJsonString(section["kind"]) ? section["kind"] : "";
	if (kind === "content") return blocks(section["content"], renderer);
	if (kind === "declarations") {
		return arrayOf(section["declarations"])
			.filter(isJsonObject)
			.map((declaration) => {
				const code = arrayOf(declaration["tokens"])
					.filter(isJsonObject)
					.map((token) => (isJsonString(token["text"]) ? token["text"] : ""))
					.join("");
				const language = arrayOf(declaration["languages"]).find(isJsonString);
				return code ? fence(code, language === "occ" ? "objc" : language) : "";
			})
			.filter(Boolean);
	}
	const out: string[] = [];
	const title = isJsonString(section["title"])
		? section["title"]
		: kind === "parameters"
			? "Parameters"
			: "";
	if (title) out.push(`## ${title}`);
	const items = arrayOf(section["parameters"] ?? section["items"]).filter(
		isJsonObject,
	);
	for (const item of items) {
		const name = isJsonString(item["name"]) ? item["name"] : "";
		const body = blocks(item["content"], renderer).join("\n\n");
		out.push(name ? `- **${name}**${body ? `: ${body}` : ""}` : `- ${body}`);
	}
	out.push(...blocks(section["content"], renderer));
	return out.filter(Boolean);
}

function blocks(value: JsonValue | undefined, renderer: Renderer): string[] {
	const out: string[] = [];
	for (const block of arrayOf(value)) {
		if (!isJsonObject(block) || !take(renderer)) continue;
		const type = isJsonString(block["type"]) ? block["type"] : "";
		switch (type) {
			case "paragraph":
				out.push(inline(block["inlineContent"], renderer));
				break;
			case "heading": {
				const level = isJsonNumber(block["level"]) ? block["level"] : 2;
				const text = isJsonString(block["text"]) ? block["text"] : "";
				if (text)
					out.push(`${"#".repeat(Math.min(6, Math.max(1, level)))} ${text}`);
				break;
			}
			case "codeListing": {
				const code = arrayOf(block["code"]).filter(isJsonString).join("\n");
				const syntax = isJsonString(block["syntax"]) ? block["syntax"] : "";
				if (code) out.push(fence(code, syntax));
				break;
			}
			case "unorderedList":
			case "orderedList": {
				const items = arrayOf(block["items"]).filter(isJsonObject);
				const lines = items.map((item, index) => {
					const marker = type === "orderedList" ? `${index + 1}. ` : "- ";
					const body = blocks(item["content"], renderer).join("\n\n");
					return `${marker}${body.replace(/\n/g, `\n${" ".repeat(marker.length)}`)}`;
				});
				if (lines.length) out.push(lines.join("\n"));
				break;
			}
			case "aside": {
				const name = isJsonString(block["name"])
					? block["name"]
					: isJsonString(block["style"])
						? block["style"]
						: "Note";
				const body = blocks(block["content"], renderer).join("\n\n");
				out.push(
					[`**${name}**`, body]
						.filter(Boolean)
						.join("\n\n")
						.replace(/^/gm, "> "),
				);
				break;
			}
			case "table": {
				const rows = arrayOf(block["rows"]).map((row) =>
					arrayOf(row).map((cell) =>
						blocks(cell, renderer).join(" ").replace(/\|/g, "\\|"),
					),
				);
				const [header, ...body] = rows;
				if (header?.length) {
					out.push(
						[
							`| ${header.join(" | ")} |`,
							`| ${header.map(() => "---").join(" | ")} |`,
							...body.map((row) => `| ${row.join(" | ")} |`),
						].join("\n"),
					);
				}
				break;
			}
			case "termList": {
				const lines = arrayOf(block["items"])
					.filter(isJsonObject)
					.map((item) => {
						const term = isJsonObject(item["term"])
							? inline(item["term"]["inlineContent"], renderer)
							: "";
						const definition = isJsonObject(item["definition"])
							? blocks(item["definition"]["content"], renderer).join(" ")
							: "";
						return `**${term}**\n: ${definition}`;
					});
				if (lines.length) out.push(lines.join("\n"));
				break;
			}
			case "links": {
				const list = referenceList(block["items"], renderer);
				if (list) out.push(list);
				break;
			}
			default: {
				if (Array.isArray(block["inlineContent"])) {
					out.push(inline(block["inlineContent"], renderer));
				} else {
					for (const key of ["content", "columns", "tabs"]) {
						const nested = arrayOf(block[key]);
						if (nested.length === 0) continue;
						for (const child of nested) {
							if (isJsonObject(child) && !isJsonString(child["type"])) {
								out.push(...blocks(child["content"], renderer));
							} else out.push(...blocks([child], renderer));
						}
					}
				}
			}
		}
	}
	return out.filter((part) => part.trim().length > 0);
}

function inline(value: JsonValue | undefined, renderer: Renderer): string {
	let out = "";
	for (const node of arrayOf(value)) {
		if (!isJsonObject(node) || !take(renderer)) continue;
		const type = isJsonString(node["type"]) ? node["type"] : "";
		const nested = () => inline(node["inlineContent"], renderer);
		switch (type) {
			case "text":
				out += isJsonString(node["text"]) ? node["text"] : "";
				break;
			case "codeVoice":
				out += isJsonString(node["code"]) ? `\`${node["code"]}\`` : "";
				break;
			case "emphasis":
			case "newTerm":
				out += `*${nested()}*`;
				break;
			case "strong":
			case "inlineHead":
				out += `**${nested()}**`;
				break;
			case "reference": {
				const identifier = isJsonString(node["identifier"])
					? node["identifier"]
					: "";
				const reference = resolveReference(identifier, renderer);
				const title = isJsonString(node["overridingTitle"])
					? node["overridingTitle"]
					: (reference?.title ?? identifier.split("/").pop() ?? "");
				out += reference?.url ? `[${title}](${reference.url})` : title;
				break;
			}
			case "link": {
				const destination = isJsonString(node["destination"])
					? node["destination"]
					: "";
				const title = isJsonString(node["title"]) ? node["title"] : destination;
				out += destination ? `[${title}](${destination})` : title;
				break;
			}
			case "image":
				break;
			default:
				out += Array.isArray(node["inlineContent"])
					? nested()
					: isJsonString(node["text"])
						? node["text"]
						: "";
		}
	}
	return out.trim();
}

function referenceList(value: JsonValue | undefined, renderer: Renderer) {
	const lines = arrayOf(value)
		.filter(isJsonString)
		.map((identifier) => {
			const reference = resolveReference(identifier, renderer);
			if (!reference?.url) return "";
			const label = reference.title ?? identifier;
			return reference.abstract
				? `- [${label}](${reference.url}): ${reference.abstract}`
				: `- [${label}](${reference.url})`;
		})
		.filter(Boolean);
	return lines.join("\n");
}

function resolveReference(identifier: string, renderer: Renderer) {
	const reference = renderer.references[identifier];
	if (!isJsonObject(reference)) return undefined;
	const rawUrl = isJsonString(reference["url"]) ? reference["url"] : undefined;
	return {
		url: rawUrl ? absoluteDoccUrl(rawUrl, renderer.page) : undefined,
		title: isJsonString(reference["title"]) ? reference["title"] : undefined,
		abstract: inline(reference["abstract"], renderer),
	};
}

function absoluteDoccUrl(raw: string, page: URL) {
	try {
		return new URL(raw, page).href;
	} catch {
		return undefined;
	}
}

function fence(code: string, language = "") {
	const marker = "`".repeat(Math.max(3, longestBacktickRun(code) + 1));
	return `${marker}${language}\n${code}\n${marker}`;
}

function longestBacktickRun(value: string) {
	let longest = 0;
	for (const match of value.matchAll(/`+/g)) {
		longest = Math.max(longest, match[0].length);
	}
	return longest;
}

function arrayOf(value: JsonValue | undefined): JsonValue[] {
	return Array.isArray(value) ? value : [];
}

function take(renderer: Renderer) {
	return renderer.nodes++ < maxNodes;
}
