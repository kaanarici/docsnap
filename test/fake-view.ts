import type { JsonObject } from "../src/core/json.ts";
import type { BrowserView } from "../src/render/chromium.ts";
import { testSettings } from "./fixtures.ts";

export type Call = {
	method: string;
	params: JsonObject;
};

// A render settles, scrolls, and waits for a quiet network: about a second
// even against a fake view.
export const rendering = () => testSettings({ timeoutMs: 5_000 });

// A request as Chrome's Fetch domain pauses it.
export type PausedRequest = {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	resourceType?: string;
	frameId?: string;
	networkId?: string;
};

// A browser that renders every page as the same readable document at
// renderedUrl, answers CDP methods from responses, and records every call.
// Without renderedUrl, rendering fails. While the renderer navigates to a
// page, loading runs, as the page's own requests would.
export class FakeView implements BrowserView {
	closed = false;
	readonly calls: Call[] = [];
	loading?: (url: string) => Promise<void>;
	private readonly listeners = new Map<
		string,
		Array<(event: { data: JsonObject }) => void>
	>();
	private readonly answers = new Map<string, (call: Call) => void>();
	private paused = 0;

	constructor(
		private readonly renderedUrl?: string,
		private readonly responses: Record<string, JsonObject> = {},
	) {}

	async cdp(method: string, params: JsonObject = {}) {
		const call = { method, params };
		this.calls.push(call);
		const requestId = params["requestId"];
		if (method.startsWith("Fetch.") && typeof requestId === "string")
			this.answers.get(requestId)?.(call);
		return this.responses[method] ?? {};
	}

	async evaluate(expression: string) {
		this.calls.push({ method: "evaluate", params: { expression } });
		if (!this.renderedUrl) throw new Error("render unavailable");
		if (expression.includes("pendingFrames"))
			return [true, 120, 1, false, 1, 0];
		const body = `<html><body><main>${"Rendered docs ".repeat(10)}</main></body></html>`;
		return [body, this.renderedUrl, body.length, ""];
	}

	async navigate(url: string) {
		this.calls.push({ method: "navigate", params: { url } });
		if (url === "about:blank") return;
		if (!this.renderedUrl) throw new Error("render unavailable");
		await this.loading?.(url);
	}

	addEventListener(
		type: `${string}.${string}`,
		listener: (event: { data: JsonObject }) => void,
	) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	emit(type: `${string}.${string}`, data: JsonObject) {
		for (const listener of this.listeners.get(type) ?? []) listener({ data });
	}

	// Pauses a request, and resolves with the renderer's answer to it:
	// Fetch.fulfillRequest or Fetch.failRequest.
	pause(request: PausedRequest): Promise<Call> {
		const requestId = `paused-${++this.paused}`;
		const answer = new Promise<Call>((resolve) =>
			this.answers.set(requestId, resolve),
		);
		this.emit("Fetch.requestPaused", {
			requestId,
			request: {
				url: request.url,
				method: request.method ?? "GET",
				headers: request.headers ?? {},
			},
			resourceType: request.resourceType ?? "Script",
			frameId: request.frameId ?? "main",
			...(request.networkId ? { networkId: request.networkId } : {}),
		});
		return answer;
	}

	close() {
		this.closed = true;
	}
}
