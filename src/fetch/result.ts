import type { FailureKind, FetchResult, RedirectHop } from "../core/types.ts";

export type FetchFailure = Extract<FetchResult, { ok: false }>;

export function failed(
	url: string,
	finalUrl: string,
	status: number,
	error: string,
	kind: FailureKind,
	redirects: RedirectHop[] = [],
): FetchFailure {
	return {
		url,
		finalUrl,
		status,
		contentType: "",
		body: "",
		ok: false,
		redirects,
		fetchedAt: new Date().toISOString(),
		error,
		failureKind: kind,
	};
}

export function failureKind(status: number): FailureKind {
	if (status === 404 || status === 410) return "not_found";
	if (status === 401 || status === 403) return "blocked";
	if (status > 0) return "http";
	return "fetch";
}

export function emptyResourceResult(
	input: FetchResult,
	error: string,
): FetchFailure {
	return rejected(input, error, "empty");
}

export function filteredNonPageResult(
	input: FetchResult,
	defaultFetchedAt = false,
): FetchFailure {
	const result = rejected(
		input,
		input.url !== input.finalUrl || input.redirects?.length
			? "redirected to a filtered non-page URL"
			: "filtered non-page URL",
		"blocked",
		input.body,
	);
	if (!result.fetchedAt && defaultFetchedAt)
		result.fetchedAt = new Date().toISOString();
	return result;
}

// A fetched response docsnap will not use as a page keeps its location and
// validators.
function rejected(
	input: FetchResult,
	error: string,
	failureKind: FailureKind,
	body = "",
): FetchFailure {
	const result: FetchFailure = {
		url: input.url,
		finalUrl: input.finalUrl,
		redirects: input.redirects ?? [],
		status: input.status,
		contentType: input.contentType,
		body,
		ok: false,
		error,
		failureKind,
	};
	if (input.fetchedAt) result.fetchedAt = input.fetchedAt;
	return result;
}
