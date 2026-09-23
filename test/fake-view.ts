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

// A browser that renders every page as the same readable document at
// renderedUrl, answers CDP methods from responses, and records every call.
// Without renderedUrl, rendering fails.
export class FakeView implements BrowserView {
	closed = false;
	readonly calls: Call[] = [];

	constructor(
		private readonly renderedUrl?: string,
		private readonly responses: Record<string, JsonObject> = {},
	) {}

	async cdp(method: string, params: JsonObject = {}) {
		this.calls.push({ method, params });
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
		if (url !== "about:blank" && !this.renderedUrl)
			throw new Error("render unavailable");
	}

	addEventListener(
		_type: `${string}.${string}`,
		_listener: (event: { data: JsonObject }) => void,
	) {}

	close() {
		this.closed = true;
	}
}
