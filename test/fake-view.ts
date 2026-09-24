import type { JsonObject } from "../src/core/json.ts";
import type { Settings } from "../src/core/types.ts";
import type { BrowserView } from "../src/render/browser.ts";
import { createChromiumRenderer } from "../src/render/chromium.ts";
import type { Clock } from "../src/render/run.ts";
import { testSettings } from "./fixtures.ts";

export type Call = {
	method: string;
	params: JsonObject;
};

// Settings whose timeout leaves a render its whole settle budget.
export const rendering = () => testSettings({ timeoutMs: 5_000 });

// Time that passes only when the renderer waits, so a render's settle
// checks and quiet windows take no wall-clock time.
export function virtualClock(): Clock {
	let now = 0;
	return {
		now: () => now,
		sleep: (ms) => {
			now += ms;
			return new Promise((resolve) => setImmediate(() => resolve()));
		},
	};
}

// A renderer over a fake view, on virtual time.
export const fakeRenderer = (view: BrowserView, settings: Settings) =>
	createChromiumRenderer(view, settings, { clock: virtualClock() });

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
		Array<(event: { data: unknown }) => void>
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
			return [true, 120, 1, false, 1, 0, 0];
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
		listener: (event: { data: unknown }) => void,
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
