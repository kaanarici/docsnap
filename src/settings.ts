import { InputError } from "./core/errors.ts";
import { defaultCrawlMax, maxCrawlPages } from "./core/limits.ts";
import type {
	CrawlSettings,
	Plugin,
	RenderMode,
	Settings,
} from "./core/types.ts";
import { writerside } from "./plugins/writerside.ts";
import { validatePublicHttpUrl } from "./security/url.ts";

export const defaultPlugins: readonly Plugin[] = [writerside];

const defaultUserAgent =
	"Mozilla/5.0 (compatible; docsnap; +https://npmjs.com/package/docsnap)";
const maxUserAgentChars = 1024;
const maxPathPatterns = 32;
const maxPathPatternChars = 512;

export type FetchOptions = {
	userAgent?: string;
	// Idle timeout per request; large bodies get more time.
	timeoutMs?: number;
	maxBytes?: number;
	// Probe a Markdown alternate (page.md) before the requested page.
	preferMarkdown?: boolean;
	// Read pages through local Chrome: never (the default), auto for pages
	// that serve an empty app shell, or always. Screenshots and PDFs use
	// Chrome whatever this says.
	render?: RenderMode;
	// Read the text in images and scanned PDF pages; on by default.
	ocr?: boolean;
	concurrency?: number;
	plugins?: readonly Plugin[];
	signal?: AbortSignal;
};

export type CrawlOptions = FetchOptions & {
	max?: number;
	include?: string[];
	exclude?: string[];
};

export function resolveSettings(options: FetchOptions = {}): Settings {
	const concurrency = positiveInteger(
		options.concurrency ?? 16,
		"concurrency",
		256,
	);
	const userAgent = options.userAgent ?? defaultUserAgent;
	if (
		userAgent.length < 1 ||
		userAgent.length > maxUserAgentChars ||
		/[^\x20-\x7e\x80-\xff]/.test(userAgent)
	) {
		throw new InputError(
			`--user-agent must be 1 to ${maxUserAgentChars} printable characters`,
		);
	}
	const settings: Settings = {
		userAgent,
		timeoutMs: positiveInteger(options.timeoutMs ?? 10_000, "timeout"),
		maxBytes: positiveInteger(options.maxBytes ?? 32 * 1024 * 1024, "maxBytes"),
		preferMarkdown: options.preferMarkdown ?? false,
		render: renderMode(options.render),
		ocr: options.ocr ?? true,
		concurrency,
		perOrigin: Math.min(concurrency, 8),
		plugins: options.plugins ?? defaultPlugins,
	};
	if (options.signal) settings.signal = options.signal;
	return settings;
}

export function resolveCrawlSettings(
	url: string,
	options: CrawlOptions = {},
): CrawlSettings {
	return {
		...resolveSettings(options),
		seedUrl: publicUrl(url),
		max: positiveInteger(options.max ?? defaultCrawlMax, "max", maxCrawlPages),
		include: pathPatterns(options.include ?? [], "--include"),
		exclude: pathPatterns(options.exclude ?? [], "--exclude"),
	};
}

// A URL the caller supplied, with https:// assumed when no scheme is given.
export function publicUrl(value: string): string {
	let href: string;
	try {
		href = (
			/^[a-z][a-z0-9+.-]*:/i.test(value)
				? new URL(value)
				: new URL(`https://${value}`)
		).href;
	} catch {
		throw new InputError(`Invalid URL: ${value}`);
	}
	const unsafe = validatePublicHttpUrl(href);
	if (unsafe) throw new InputError(`Unsafe URL: ${unsafe}`);
	return href;
}

const renderModes: readonly RenderMode[] = ["auto", "always", "never"];

// JavaScript callers can pass anything.
function renderMode(value: unknown): RenderMode {
	if (value === undefined) return "never";
	const mode = renderModes.find((known) => known === value);
	if (!mode) throw new InputError("render must be auto, always, or never");
	return mode;
}

export function positiveInteger(
	value: number,
	name: string,
	max = Number.MAX_SAFE_INTEGER,
) {
	if (!Number.isSafeInteger(value) || value < 1)
		throw new InputError(`${name} must be a positive integer`);
	if (value > max) throw new InputError(`${name} must be ${max} or fewer`);
	return value;
}

function pathPatterns(values: string[], flag: string) {
	if (values.length > maxPathPatterns)
		throw new InputError(
			`${flag} may be repeated ${maxPathPatterns} times or fewer`,
		);
	const patterns = new Set<string>();
	for (const value of values) {
		if (
			!value.startsWith("/") ||
			value.length > maxPathPatternChars ||
			value.includes("?") ||
			value.includes("#") ||
			[...value].some((character) => {
				const code = character.charCodeAt(0);
				return code < 32 || code === 127;
			})
		) {
			throw new InputError(`${flag} requires a URL path glob such as /docs/**`);
		}
		try {
			new Bun.Glob(value);
		} catch {
			throw new InputError(`Invalid ${flag} glob: ${value}`);
		}
		patterns.add(value);
	}
	return [...patterns];
}
