import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { awaitWithSignal } from "../core/parallel.ts";

const blockedHostname = /(^|\.)localhost$/i;
const addressCacheTtlMs = 60_000;
export const maxPublicUrlChars = 16_384;
const sensitiveQueryName =
	/^(?:api[-_]?(?:key|token)|access[-_]?(?:key|token)|auth(?:entication|orization)?(?:[-_]?token)?|client[-_]?secret|credential|jwt|key|password|secret(?:[-_]?key)?|session(?:[-_]?id)?|sig(?:nature)?|token|x-(?:amz|goog)-(?:credential|security-token|signature))$/i;
let testOrigin: string | undefined;
const addressCache = new Map<
	string,
	{ addresses: PublicAddress[]; expires: number }
>();

export type PublicHttpAddress = {
	url: URL;
	hostname: string;
	address: string;
	family: 4 | 6;
	addresses: PublicAddress[];
};

export class UnsafeUrlError extends Error {}

export type PublicAddress = {
	address: string;
	family: 4 | 6;
};

export function validatePublicHttpUrl(raw: string): string | undefined {
	if (raw.length > maxPublicUrlChars) return "URL is too long";
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return "invalid URL";
	}
	if (url.href.length > maxPublicUrlChars) return "URL is too long";
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return "URL must use http or https";
	}
	if (url.username || url.password) {
		return "URL credentials are not allowed";
	}
	if (hasSensitiveQuery(url)) {
		return "credential-like query parameters are not allowed";
	}
	if (allowsExactTestOrigin(url)) return undefined;
	const hostname = normalizedHostname(url);
	if (!hostname || blockedHostname.test(hostname)) {
		return "localhost URLs are not allowed";
	}
	if (!hostname.includes(".") && !isIP(hostname)) {
		return "single-label hostnames are not allowed";
	}
	const ipVersion = isIP(hostname);
	if (
		(ipVersion === 4 || ipVersion === 6) &&
		!isPublicIp(hostname, ipVersion)
	) {
		return "private or internal IP addresses are not allowed";
	}
	return undefined;
}

export async function resolvePublicHttpUrl(
	raw: string,
	signal?: AbortSignal,
): Promise<PublicHttpAddress> {
	const syntaxError = validatePublicHttpUrl(raw);
	if (syntaxError) throw new UnsafeUrlError(syntaxError);

	const url = new URL(raw);
	const hostname = normalizedHostname(url);
	const ipVersion = isIP(hostname);
	if (ipVersion === 4 || ipVersion === 6) {
		const address: PublicAddress = { address: hostname, family: ipVersion };
		return { url, hostname, ...address, addresses: [address] };
	}
	const cached = addressCache.get(hostname);
	if (cached && cached.expires > Date.now()) {
		const [address] = cached.addresses;
		if (!address)
			throw new UnsafeUrlError("hostname did not resolve to a public address");
		return {
			url,
			hostname,
			address: address.address,
			family: address.family,
			addresses: cached.addresses,
		};
	}

	const publicAddresses = validateResolvedAddresses(
		await lookupWithSignal(hostname, signal),
	);
	const [address] = publicAddresses;
	if (!address)
		throw new UnsafeUrlError("hostname did not resolve to a public address");
	addressCache.set(hostname, {
		addresses: publicAddresses,
		expires: Date.now() + addressCacheTtlMs,
	});
	return {
		url,
		hostname,
		address: address.address,
		family: address.family,
		addresses: publicAddresses,
	};
}

export function validateResolvedAddresses(
	addresses: Array<{ address: string; family: number }>,
): PublicAddress[] {
	if (addresses.length === 0)
		throw new UnsafeUrlError("hostname did not resolve");
	for (const address of addresses) {
		if (
			(address.family === 4 || address.family === 6) &&
			!isPublicIp(address.address, address.family)
		) {
			throw new UnsafeUrlError(
				"hostname resolves to a private or internal address",
			);
		}
	}
	const publicAddresses = uniqueAddresses(
		addresses.filter(
			(item): item is PublicAddress =>
				(item.family === 4 || item.family === 6) &&
				isPublicIp(item.address, item.family),
		),
	);
	if (publicAddresses.length === 0) {
		throw new UnsafeUrlError("hostname did not resolve to a public address");
	}
	return publicAddresses;
}

async function lookupWithSignal(hostname: string, signal?: AbortSignal) {
	return awaitWithSignal(
		lookup(hostname, { all: true, verbatim: true }),
		signal,
	);
}

function normalizedHostname(url: URL): string {
	return url.hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "")
		.toLowerCase();
}

function allowsExactTestOrigin(url: URL): boolean {
	const allowed = testOrigin;
	if (!allowed) return false;
	let allowedUrl: URL;
	try {
		allowedUrl = new URL(allowed);
	} catch {
		return false;
	}
	return (
		allowed === allowedUrl.origin &&
		allowedUrl.protocol === "http:" &&
		allowedUrl.hostname === "127.0.0.1" &&
		allowedUrl.port !== "" &&
		url.origin === allowedUrl.origin
	);
}

// Test code imports this source-only hook directly. It is not exported by the
// package or read from the ambient environment, so a repository .env file
// cannot weaken the public-network boundary of the installed CLI.
export function setTestOriginForTests(origin: string | undefined) {
	if (process.env.NODE_ENV !== "test") {
		throw new Error(
			"The private-origin test hook is only available under bun test",
		);
	}
	testOrigin = origin;
}

export function hasSensitiveQuery(url: URL): boolean {
	return [...url.searchParams.keys()].some((name) =>
		sensitiveQueryName.test(name),
	);
}

function uniqueAddresses(addresses: PublicAddress[]): PublicAddress[] {
	const seen = new Set<string>();
	return addresses
		.sort((a, b) => a.family - b.family)
		.filter((address) => {
			const key = `${address.family}:${address.address}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
}

// Public means globally routable: any IPv4 address or IPv6 global unicast
// (2000::/3), minus special-purpose ranges. IPv4-mapped IPv6 addresses are
// checked against the IPv4 ranges.
const publicRanges = addressRanges("0.0.0.0/0 2000::/3");
const specialRanges = addressRanges(
	"0.0.0.0/8 10.0.0.0/8 127.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/3 2001::/32 2001:2::/48 2001:10::/28 2001:20::/28 2001:db8::/32 2002::/16 3fff::/20",
);

function addressRanges(cidrs: string) {
	const ranges = new BlockList();
	for (const cidr of cidrs.split(" ")) {
		const [network = "", prefix] = cidr.split("/");
		ranges.addSubnet(
			network,
			Number(prefix),
			isIP(network) === 6 ? "ipv6" : "ipv4",
		);
	}
	return ranges;
}

function isPublicIp(address: string, family: 4 | 6): boolean {
	if (isIP(address) !== family) return false;
	const type = family === 4 ? "ipv4" : "ipv6";
	return (
		publicRanges.check(address, type) && !specialRanges.check(address, type)
	);
}
