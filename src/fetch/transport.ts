import type { IncomingMessage } from "node:http";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { HeaderMap, HttpResponse, PipelineConfig } from "../core/types.ts";
import {
	type PublicAddress,
	type PublicHttpAddress,
	resolvePublicHttpUrl,
} from "../security/url.ts";
import {
	FetchTimeoutError,
	InvalidResponseError,
	RequestLimitError,
	ResponseTooLargeError,
} from "./errors.ts";

export type { HttpResponse };
export type RequestBudget = { remaining: number };

const httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64 });
const httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64 });
// A body may take the idle timeout plus this throughput floor; slower
// trickles time out, anything faster completes regardless of total size.
const minBodyBytesPerSecond = 32 * 1024;

export async function requestPublicHttp(
	raw: string,
	headers: Record<string, string>,
	config: PipelineConfig,
	options: {
		signal?: AbortSignal;
		maxBytes?: number;
		budget?: RequestBudget;
	} = {},
): Promise<HttpResponse> {
	options.signal?.throwIfAborted();
	const resolved = await resolvePublicHttpUrl(raw, options.signal);
	options.signal?.throwIfAborted();
	const maxBytes = Math.min(
		config.maxBytes,
		options.maxBytes ?? config.maxBytes,
	);
	let lastError: unknown;
	for (const address of resolved.addresses) {
		if (options.budget && options.budget.remaining-- <= 0)
			throw new RequestLimitError("request attempt limit reached");
		options.signal?.throwIfAborted();
		try {
			return await requestAddress(
				raw,
				headers,
				config,
				resolved,
				address,
				maxBytes,
				options.signal,
			);
		} catch (error) {
			if (!isConnectionFailure(error)) throw error;
			lastError = error;
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function isConnectionFailure(error: unknown): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT"].includes(
			String(error.code),
		)
	);
}

export function bodyDeadlineMs(idleMs: number, bytes: number): number {
	return idleMs + (bytes / minBodyBytesPerSecond) * 1000;
}

function requestAddress(
	raw: string,
	headers: Record<string, string>,
	config: PipelineConfig,
	resolved: PublicHttpAddress,
	address: PublicAddress,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<HttpResponse> {
	const request =
		resolved.url.protocol === "https:" ? httpsRequest : httpRequest;
	const port = Number(
		resolved.url.port || (resolved.url.protocol === "https:" ? 443 : 80),
	);
	const lookup = pinnedLookup(address);
	const idleMs = config.timeoutMs;
	return new Promise((resolve, reject) => {
		let settled = false;
		let headersReceived = false;
		let removeAbort = () => {};
		const resolveOnce = (response: HttpResponse) => {
			if (settled) return;
			settled = true;
			removeAbort();
			resolve(response);
		};
		const rejectOnce = (cause: unknown) => {
			if (settled) return;
			settled = true;
			removeAbort();
			reject(cause);
		};
		const req = request(
			{
				protocol: resolved.url.protocol,
				hostname: resolved.hostname,
				port,
				path: `${resolved.url.pathname}${resolved.url.search}`,
				method: "GET",
				headers: { ...headers, "accept-encoding": "gzip, deflate, br" },
				agent: resolved.url.protocol === "https:" ? httpsAgent : httpAgent,
				lookup,
				signal,
				servername:
					resolved.hostname === address.address ? undefined : resolved.hostname,
				timeout: idleMs,
			},
			(res) => {
				headersReceived = true;
				const status = res.statusCode ?? 0;
				const headers = responseHeaders(res);
				if (status >= 300 && status <= 399 && status !== 304) {
					if (res.socket) res.socket.destroy();
					else res.destroy();
					resolveOnce({ url: raw, status, headers, body: new Uint8Array() });
					return;
				}
				void readIncoming(res, maxBytes, idleMs)
					.then((body) =>
						resolveOnce({
							url: raw,
							status,
							headers,
							body:
								status === 304
									? body
									: decodeContent(
											body,
											res.headers["content-encoding"]?.toString(),
											maxBytes,
										),
						}),
					)
					.catch(rejectOnce);
			},
		);
		const abort = (error: Error) => {
			req.destroy(error);
			rejectOnce(error);
		};
		req.on("error", rejectOnce);
		if (signal) {
			const onAbort = () => {
				const error =
					signal.reason instanceof Error
						? signal.reason
						: new Error("request aborted");
				abort(error);
			};
			signal.addEventListener("abort", onAbort, { once: true });
			removeAbort = () => signal.removeEventListener("abort", onAbort);
			if (signal.aborted) {
				onAbort();
				return;
			}
		}
		req.on("timeout", () =>
			abort(
				new FetchTimeoutError(
					headersReceived
						? `request timed out: no data for ${seconds(idleMs)}`
						: `request timed out: no response within ${seconds(idleMs)}`,
				),
			),
		);
		req.end();
	});
}

export function pinnedLookup(address: PublicAddress): LookupFunction {
	const lookup: LookupFunction = (_hostname, options, callback) => {
		if (options.all) {
			callback(null, [{ address: address.address, family: address.family }]);
			return;
		}
		callback(null, address.address, address.family);
	};
	return lookup;
}

function seconds(ms: number) {
	return `${Math.round(ms / 100) / 10}s`;
}

export function decodeContent(
	body: Uint8Array,
	contentEncoding: string | undefined,
	maxBytes: number,
): Uint8Array {
	const encodings = (contentEncoding ?? "")
		.split(",")
		.map((value) => value.trim().toLowerCase())
		.filter((value) => value && value !== "identity");
	if (encodings.length === 0) return body;
	const options = { maxOutputLength: maxBytes };
	let decoded = body;
	try {
		for (const encoding of encodings.reverse()) {
			if (encoding === "br") decoded = brotliDecompressSync(decoded, options);
			else if (encoding === "gzip" || encoding === "x-gzip") {
				decoded = gunzipSync(decoded, options);
			} else if (encoding === "deflate") {
				decoded = inflateSync(decoded, options);
			} else {
				throw new Error(`unsupported content encoding: ${encoding}`);
			}
		}
	} catch (error) {
		if (isOutputLimit(error)) throw new ResponseTooLargeError(maxBytes);
		throw new InvalidResponseError(
			error instanceof Error ? error.message : String(error),
		);
	}
	return decoded;
}

function isOutputLimit(error: unknown) {
	return (
		error instanceof Error &&
		"code" in error &&
		error.code === "ERR_BUFFER_TOO_LARGE"
	);
}

function responseHeaders(response: IncomingMessage): HeaderMap {
	const headers = new Headers();
	for (const [name, value] of Object.entries(response.headers)) {
		if (Array.isArray(value)) {
			for (const item of value) headers.append(name, item);
		} else if (value !== undefined) {
			headers.set(name, value);
		}
	}
	return headers;
}

async function readIncoming(
	response: IncomingMessage,
	maxBytes: number,
	idleMs: number,
): Promise<Uint8Array> {
	const started = Date.now();
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of response) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		bytes += buffer.byteLength;
		if (bytes > maxBytes) {
			response.destroy();
			throw new ResponseTooLargeError(maxBytes);
		}
		chunks.push(buffer);
		if (Date.now() - started > bodyDeadlineMs(idleMs, bytes)) {
			response.destroy();
			throw new FetchTimeoutError(
				`request timed out: body arrived slower than ${minBodyBytesPerSecond / 1024} KB/s`,
			);
		}
	}
	return Buffer.concat(chunks, bytes);
}
