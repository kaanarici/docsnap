import {
	type CrawlSettings,
	type DiscoveredUrl,
	type DiscoverySource,
	discoverySourceScore,
} from "../core/types.ts";
import { isIgnoredAssetPath } from "../core/url.ts";

const pathGlobs = new Map<string, Bun.Glob>();

export function scopeFromSeed(seed: string): string {
	const url = new URL(seed);
	if (url.pathname === "/" || url.pathname === "") return "/";
	if (url.pathname.endsWith("/")) return url.pathname;
	// A file name ends in an extension; a version, such as 5.4, does not.
	if (/\.[a-z][a-z0-9]*$/i.test(url.pathname))
		return url.pathname.replace(/\/[^/]*$/, "/") || "/";
	const parts = url.pathname.split("/").filter(Boolean);
	return parts.length <= 2 ? url.pathname : `/${parts.slice(0, -1).join("/")}/`;
}

export function inScope(raw: string, seed: string, scope: string): boolean {
	const url = new URL(raw);
	const base = new URL(seed);
	return (
		url.origin === base.origin &&
		pathInScope(url.pathname, scope) &&
		!isIgnoredAssetPath(url.pathname)
	);
}

export function pathAllowed(
	raw: string,
	config: Pick<CrawlSettings, "include" | "exclude">,
): boolean {
	const pathname = new URL(raw).pathname;
	const matches = (pattern: string) => {
		let glob = pathGlobs.get(pattern);
		if (!glob) {
			glob = new Bun.Glob(pattern);
			pathGlobs.set(pattern, glob);
		}
		if (glob.match(pathname)) return true;
		if (!pattern.endsWith("/**")) return false;
		const root = pattern.slice(0, -3).replace(/\/$/, "") || "/";
		return pathname === root || pathname === `${root}/`;
	};
	return (
		(config.include.length === 0 || config.include.some(matches)) &&
		!config.exclude.some(matches)
	);
}

// Scope checks ignore path case: sites such as Apple Developer
// Documentation link to /documentation/SwiftUI/View while serving
// /documentation/swiftui/view.
export function pathInScope(rawPathname: string, rawScope: string): boolean {
	const pathname = rawPathname.toLowerCase();
	const scope = rawScope.toLowerCase();
	if (scope === "/") return true;
	if (scope.endsWith("/")) {
		const sectionRoot = scope.slice(0, -1);
		const pageVariant = pagePathVariant(pathname);
		return (
			pathname === sectionRoot ||
			pathname.startsWith(scope) ||
			(pageVariant !== undefined && pageVariant === sectionRoot)
		);
	}
	return pathname === scope || pathname.startsWith(`${scope}/`);
}

export function chooseScope(inputScope: string, seed: string, links: string[]) {
	const seedPath = new URL(seed).pathname;
	const seedScope = scopeFromSeed(seed);
	const baseScope =
		inputScope !== "/" && pathInScope(seedPath, inputScope)
			? inputScope
			: seedScope;
	// A URL that names a scope, with or without its slash, is that scope.
	const bare = (path: string) => path.replace(/\/$/, "");
	if (inputScope !== "/" && bare(seedPath) === bare(inputScope))
		return inputScope;
	let best = baseScope;
	let bestCount = countInScope(links, seed, best);
	for (const scope of parentScopes(baseScope)) {
		if ((scope === "/" || isLocaleOnlyScope(scope)) && bestCount >= 3) continue;
		const count = countInScope(links, seed, scope);
		if (count > bestCount + 2) {
			best = scope;
			bestCount = count;
		}
	}
	return best;
}

function pagePathVariant(pathname: string) {
	const match = pathname.match(/\.(?:html?|mdx?|txt)$/i);
	return match ? pathname.slice(0, match.index) : undefined;
}

function countInScope(links: string[], seed: string, scope: string) {
	return links.filter((link) => inScope(link, seed, scope)).length;
}

function parentScopes(scope: string) {
	const parts = scope.split("/").filter(Boolean);
	const scopes: string[] = [];
	for (let i = parts.length - 1; i >= 1; i--) {
		scopes.push(`/${parts.slice(0, i).join("/")}/`);
	}
	scopes.push("/");
	return scopes;
}

function isLocaleOnlyScope(scope: string) {
	return /^\/[a-z]{2}(?:-[a-z]{2})?\/$/i.test(scope);
}

export function addDiscovered(
	out: DiscoveredUrl[],
	seen: Set<string>,
	raw: string | undefined,
	source: DiscoverySource,
	seed: string,
	scope: string,
	fetched?: DiscoveredUrl["fetched"],
): void {
	if (!raw || !inScope(raw, seed, scope)) return;
	if (seen.has(raw)) {
		const existing = out.find((item) => item.url === raw);
		if (existing) mergeDiscovered(existing, source, fetched);
		return;
	}
	seen.add(raw);
	const discovered: DiscoveredUrl = {
		url: raw,
		source,
	};
	if (source === "seed") discovered.wasSeed = true;
	if (fetched) discovered.fetched = fetched;
	out.push(discovered);
}

function mergeDiscovered(
	target: DiscoveredUrl,
	source: DiscoverySource,
	fetched: DiscoveredUrl["fetched"],
) {
	if (source === "seed") target.wasSeed = true;
	if (fetched && !target.fetched) target.fetched = fetched;
	if (
		target.source !== "seed" &&
		discoverySourceScore(source) > discoverySourceScore(target.source)
	)
		target.source = source;
}
