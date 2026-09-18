import packageJson from "../../package.json";

export type ExtractionEngine = "defuddle" | "anydoc" | "pdf-inspector";

const engines: Record<ExtractionEngine, string> = {
	defuddle: packageJson.dependencies.defuddle,
	anydoc: packageJson.dependencies["@firecrawl/anydoc"],
	"pdf-inspector": packageJson.dependencies["@firecrawl/pdf-inspector"],
};

// Every page passes through docsnap's own cleanup, so the version always
// names docsnap; pages that went through a third-party engine name it too.
export function extractorVersion(engine?: ExtractionEngine): string {
	const own = `docsnap@${packageJson.version}`;
	return engine ? `${own} ${engine}@${engines[engine]}` : own;
}

export function isCurrentExtractorVersion(version: string | undefined) {
	if (!version) return false;
	for (const engine of Object.keys(engines) as ExtractionEngine[]) {
		if (version.includes(` ${engine}@`))
			return version === extractorVersion(engine);
	}
	return version === extractorVersion();
}
