export function whitespaceKey(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

export const setOf = (values: string, separator = " ") =>
	new Set(values.split(separator));

// The text before the first separator, or all of it when there is none.
export function beforeFirst(text: string, separator: string): string {
	const end = text.indexOf(separator);
	return end < 0 ? text : text.slice(0, end);
}

export function wordCount(value: string): number {
	return whitespaceKey(value).split(/\s+/).filter(Boolean).length;
}

export function hasMarkdownBody(markdown: string): boolean {
	const trimmed = markdown.trim();
	if (!trimmed) return false;
	if (!trimmed.startsWith("---")) return true;
	const end = trimmed.indexOf("\n---", 3);
	return end < 0 || trimmed.slice(end + 4).trim().length > 0;
}

export const invisibleTextPattern =
	"(?:\\u034f|\\p{Variation_Selector}|[\\u00ad\\u115f\\u1160\\u180e\\u200b-\\u200d\\u2060-\\u2064\\u2800\\u3164\\ufeff\\uffa0])";

const invisibleTextOnlyPattern = new RegExp(
	`^(?:\\s|${invisibleTextPattern})*$`,
	"u",
);

export function isInvisibleTextOnly(value: string) {
	return invisibleTextOnlyPattern.test(value);
}

export function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

export function stripCompleteHtmlElement(
	html: string,
	tagName: string,
): string {
	const lower = html.toLowerCase();
	const openToken = `<${tagName}`;
	const closeToken = `</${tagName}>`;
	let out = "";
	let cursor = 0;
	let index = 0;
	while (index < html.length) {
		const start = lower.indexOf(openToken, index);
		if (start === -1) break;
		const afterName = start + openToken.length;
		if (!/[\s>/]/.test(lower[afterName] ?? "")) {
			index = afterName;
			continue;
		}
		const openEnd = html.indexOf(">", afterName);
		if (openEnd === -1) break;
		const end = lower.indexOf(closeToken, openEnd + 1);
		if (end === -1) break;
		out += html.slice(cursor, start);
		cursor = end + closeToken.length;
		index = cursor;
	}
	return cursor === 0 ? html : out + html.slice(cursor);
}

const namedEntities = new Map([
	["&nbsp;", " "],
	["&amp;", "&"],
	["&lt;", "<"],
	["&gt;", ">"],
	["&quot;", '"'],
	["&apos;", "'"],
]);

export function decodeEntities(value: string) {
	return value.replace(
		/&(?:#x([0-9a-f]+)|#([0-9]+)|nbsp|amp|lt|gt|quot|apos);/gi,
		(entity, hex: string | undefined, decimal: string | undefined) => {
			if (hex || decimal) {
				const code = Number.parseInt(hex ?? decimal ?? "", hex ? 16 : 10);
				return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
					? String.fromCodePoint(code)
					: "";
			}
			return namedEntities.get(entity.toLowerCase()) ?? entity;
		},
	);
}
