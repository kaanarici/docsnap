import packageJson from "../../package.json";
import type { Settings } from "../core/types.ts";

export type ExtractionEngine = "defuddle" | "anydoc" | "pdf-inspector";

const engines: Record<ExtractionEngine, string> = {
	defuddle: packageJson.dependencies.defuddle,
	anydoc: packageJson.dependencies["@firecrawl/anydoc"],
	"pdf-inspector": packageJson.dependencies["@firecrawl/pdf-inspector"],
};

// What decides the Markdown a source yields: the versions of DocSnap and
// every extraction engine, OCR, and the plugins that may take a page over.
export function extractionIdentity(
	settings: Pick<Settings, "ocr" | "plugins">,
): string {
	return [
		extractorVersion(),
		...Object.entries(engines).map(([name, version]) => `${name}@${version}`),
		`ocr=${settings.ocr ? "on" : "off"}`,
		`plugins=${settings.plugins.map((plugin) => plugin.name).join(",")}`,
	].join(" ");
}

// Every page passes through docsnap's own cleanup, so the version always
// names docsnap; pages that went through a third-party engine name it too.
export function extractorVersion(engine?: ExtractionEngine): string {
	const own = `docsnap@${packageJson.version}`;
	return engine ? `${own} ${engine}@${engines[engine]}` : own;
}
