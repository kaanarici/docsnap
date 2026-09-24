export function urlWithoutFragment(raw: string, base?: string | URL): string {
	const url = new URL(raw, base);
	url.hash = "";
	const search = canonicalUrlSearch(url);
	url.search = "";
	return `${url.href}${search}`;
}

export function canonicalUrlSearch(url: URL) {
	if (!url.search) return "";
	const params = [...url.searchParams.entries()].sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	return `?${new URLSearchParams(params).toString()}`;
}

export function classifyDiscoveryResource(
	raw: string | URL,
	base?: string | URL,
): { url: string; source: "llms" } | undefined {
	try {
		const url = new URL(raw, base);
		if (!["http:", "https:"].includes(url.protocol)) return undefined;
		if (url.username || url.password) return undefined;
		url.hash = "";
		url.pathname = url.pathname.replace(/\/{2,}/g, "/");
		if (!url.pathname) url.pathname = "/";
		if (isLlmsResourcePath(url.pathname))
			return { url: url.href, source: "llms" };
		return undefined;
	} catch {
		return undefined;
	}
}

export function isDocumentPath(path: string) {
	return /\.(?:doc|docx|docm|ppt|pps|pot|pptx|pptm|ppsx|ppsm|xls|xlsx|xlsm|xlsb|odt|ods|odp|rtf|epub|csv|tsv|pdf)$/i.test(
		path,
	);
}

export function isLlmsResourcePath(pathname: string): boolean {
	return /\/llms(?:-(?:full|ctx(?:-full)?))?\.(?:md|txt)$/i.test(pathname);
}
