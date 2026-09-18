import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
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

function isPublicIp(address: string, family: 4 | 6): boolean {
	if (family === 4) return isPublicIpv4(address);
	return isPublicIpv6(address);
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

function isPublicIpv4(address: string): boolean {
	const parts = address.split(".").map(Number);
	if (parts.length !== 4 || parts.some((part) => part < 0 || part > 255)) {
		return false;
	}
	const a = parts[0] ?? -1;
	const b = parts[1] ?? -1;
	return !(
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 0 && parts[2] === 0) ||
		(a === 192 && b === 0 && parts[2] === 2) ||
		(a === 192 && b === 88 && parts[2] === 99) ||
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19)) ||
		(a === 198 && b === 51 && parts[2] === 100) ||
		(a === 203 && b === 0 && parts[2] === 113) ||
		a >= 224
	);
}

function isPublicIpv6(address: string): boolean {
	const segments = ipv6Segments(address);
	if (!segments) return false;
	const mappedIpv4 = ipv4FromMappedIpv6(segments);
	if (mappedIpv4) return isPublicIpv4(mappedIpv4);
	const first = segments[0] ?? 0;
	const second = segments[1] ?? 0;
	const third = segments[2] ?? 0;
	return !(
		first < 0x2000 ||
		first > 0x3fff ||
		(first === 0x2001 && second === 0) ||
		(first === 0x2001 && second === 2 && third === 0) ||
		(first === 0x2001 && (second & 0xfff0) === 0x10) ||
		(first === 0x2001 && (second & 0xfff0) === 0x20) ||
		(first === 0x2001 && second === 0x0db8) ||
		first === 0x2002 ||
		(first === 0x3fff && second <= 0x0fff)
	);
}

function ipv6Segments(address: string): number[] | undefined {
	let value = address.toLowerCase();
	if (value.includes(".")) {
		const colon = value.lastIndexOf(":");
		const tail = value.slice(colon + 1);
		if (isIP(tail) !== 4) return undefined;
		const octets = tail.split(".").map(Number);
		const a = octets[0] ?? 0;
		const b = octets[1] ?? 0;
		const c = octets[2] ?? 0;
		const d = octets[3] ?? 0;
		value = `${value.slice(0, colon)}:${((a << 8) | b).toString(16)}:${(
			(c << 8) | d
		).toString(16)}`;
	}
	const halves = value.split("::");
	if (halves.length > 2) return undefined;
	const head = splitIpv6Half(halves[0] ?? "");
	const tail = splitIpv6Half(halves[1] ?? "");
	const missing = halves.length === 2 ? 8 - head.length - tail.length : 0;
	if (missing < 0) return undefined;
	const segments = [...head, ...Array(missing).fill(0), ...tail];
	return segments.length === 8 ? segments : undefined;
}

function splitIpv6Half(value: string): number[] {
	if (!value) return [];
	return value.split(":").map((part) => Number.parseInt(part, 16));
}

function ipv4FromMappedIpv6(segments: number[]): string | undefined {
	if (
		segments[0] !== 0 ||
		segments[1] !== 0 ||
		segments[2] !== 0 ||
		segments[3] !== 0 ||
		segments[4] !== 0 ||
		segments[5] !== 0xffff
	) {
		return undefined;
	}
	const high = segments[6]!;
	const low = segments[7]!;
	return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff].join(
		".",
	);
}
