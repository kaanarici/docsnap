import packageJson from "../../package.json";
import type { PageSuccess } from "../core/types.ts";

export function renderPage(record: PageSuccess): string {
	return `${frontmatter(record)}\n${record.markdown}\n`;
}

// Frontmatter names the page, where its bytes came from, when they were
// captured, and what wrote the file. Everything else stays in the manifest.
function frontmatter(record: PageSuccess) {
	const fields: Array<[string, string | undefined]> = [
		["title", record.title ?? ""],
		["url", record.finalUrl],
		["source_url", record.sourceUrl],
		["captured_at", record.fetchedAt],
		["source_hash", record.sourceHash],
		["docsnap", packageJson.version],
	];
	return `---\n${fields
		.filter((field): field is [string, string] => field[1] !== undefined)
		.map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
		.join("\n")}\n---`;
}
