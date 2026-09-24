import { InputError } from "../core/errors.ts";

export type PlistValue = string | number | boolean | PlistValue[] | PlistDict;
export type PlistDict = { [key: string]: PlistValue };

// An XML property list of strings, integers, booleans, arrays, and
// dictionaries: all a launchd job needs.
export function plistXml(root: PlistDict) {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue(root, "")}
</plist>
`;
}

function plistValue(value: PlistValue, indent: string): string {
	if (typeof value === "string")
		return `${indent}<string>${xmlText(value)}</string>`;
	if (typeof value === "number") return `${indent}<integer>${value}</integer>`;
	if (typeof value === "boolean") return `${indent}<${value}/>`;
	const inner = `${indent}\t`;
	if (Array.isArray(value))
		return [
			`${indent}<array>`,
			...value.map((item) => plistValue(item, inner)),
			`${indent}</array>`,
		].join("\n");
	return [
		`${indent}<dict>`,
		...Object.entries(value).flatMap(([key, item]) => [
			`${inner}<key>${xmlText(key)}</key>`,
			plistValue(item, inner),
		]),
		`${indent}</dict>`,
	].join("\n");
}

function xmlText(text: string) {
	// XML 1.0 cannot carry these control characters, even escaped.
	for (const character of text) {
		const code = character.charCodeAt(0);
		if (code < 32 && code !== 9 && code !== 10 && code !== 13)
			throw new InputError(
				`Cannot write ${JSON.stringify(text)} into a launchd plist`,
			);
	}
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}
