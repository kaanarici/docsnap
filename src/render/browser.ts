import { isJsonObject, type JsonObject, type JsonValue } from "../core/json.ts";
import { awaitWithSignal } from "../core/parallel.ts";
import { blockerSource } from "./page.ts";

// A page in local Chrome: navigation, evaluation in the page's own world,
// and the DevTools protocol with its events. Event data is checked by
// whoever reads it.
export type BrowserView = {
	navigate(url: string): Promise<void>;
	cdp(method: string, params?: JsonObject): Promise<JsonValue | undefined>;
	evaluate(script: string): Promise<JsonValue | undefined>;
	addEventListener(
		type: `${string}.${string}`,
		listener: (event: { data: unknown }) => void,
	): void;
	close(): void;
};

// A desktop layout: pages lay out, lazy-load, and screenshot at this size.
export const viewport = { width: 1280, height: 800 };

const chromeFlags = [
	// Chrome resolves no hostname itself, so a request DocSnap does not
	// fulfill fails even if it escapes interception.
	"--host-resolver-rules=MAP * ~NOTFOUND",
	"--no-first-run",
	"--no-default-browser-check",
	"--disable-background-networking",
	"--disable-component-update",
	"--disable-component-extensions-with-background-pages",
	"--disable-default-apps",
	"--disable-extensions",
	"--disable-sync",
	"--disable-quic",
	"--disable-breakpad",
	// Every frame stays in the page's renderer. Chrome otherwise gives a
	// cross-site iframe its own process, whose requests bypass the page's
	// Fetch interception: they could only fail at the resolver, so the frame
	// rendered without its scripts, styles, and images, and stayed unreadable.
	// In-process, the page's interception relays them like its own.
	// Bun.WebView reaches another process's frame only through CDP's
	// deprecated non-flat session messages (Target.sendMessageToTarget; flat
	// sessions need a sessionId its cdp() cannot send). Sharing the process
	// costs little here: Chrome has no network of its own and holds no
	// credentials, so a frame can reach nothing a site could not fetch.
	"--disable-site-isolation-trials",
	"--disable-features=ServiceWorker,SharedWorker,MediaRouter,OptimizationHints,Translate,Prerender2,IsolateOrigins,site-per-process",
	"--metrics-recording-only",
	"--mute-audio",
	"--hide-scrollbars",
];

// Local Chrome, on a blank page. Bun decodes CDP answers and evaluation
// results from JSON, which is all their types here claim; their shapes are
// checked where they are read.
export async function launchChrome(): Promise<BrowserView> {
	const view = new Bun.WebView({
		backend: { type: "chrome", url: false, argv: chromeFlags },
		dataStore: "ephemeral",
		...viewport,
	});
	try {
		await view.navigate("about:blank");
	} catch (error) {
		view.close();
		throw error;
	}
	return {
		navigate: (url) => view.navigate(url),
		cdp: (method, params) => view.cdp<JsonValue | undefined>(method, params),
		evaluate: (script) => view.evaluate<JsonValue | undefined>(script),
		addEventListener: (type, listener) =>
			view.addEventListener(type, (event: Event) =>
				listener({ data: "data" in event ? event.data : undefined }),
			),
		close: () => view.close(),
	};
}

// A command without a signal of its own gives up after this long, and
// configuring a tab may take this long in all.
const commandMs = 15_000;

// A view as a render drives it. Every call gives up when its signal aborts.
// The view takes one page evaluation at a time, and CDP commands go out in
// order, so each waits for the one before it of its kind.
export type Tab = {
	navigate(url: string, signal: AbortSignal): Promise<void>;
	send(
		method: string,
		params?: JsonObject,
		signal?: AbortSignal,
	): Promise<JsonObject>;
	evaluate(
		expression: string,
		signal: AbortSignal,
	): Promise<JsonValue | undefined>;
	// Evaluates in an isolated world; the expression must not wait on the
	// page, since Fetch fulfillment shares the CDP queue.
	evaluateIn(
		contextId: number,
		expression: string,
		signal: AbortSignal,
	): Promise<JsonValue | undefined>;
	on(event: `${string}.${string}`, listener: (params: unknown) => void): void;
	close(): void;
};

export function openTab(view: BrowserView): Tab {
	const command = inTurn();
	const evaluation = inTurn();
	const send: Tab["send"] = async (method, params = {}, signal) => {
		const value = await awaitWithSignal(
			command(() => view.cdp(method, params)),
			signal ?? AbortSignal.timeout(commandMs),
		);
		if (!isJsonObject(value)) throw new Error(`CDP ${method}: invalid result`);
		return value;
	};
	return {
		navigate: (url, signal) => awaitWithSignal(view.navigate(url), signal),
		send,
		evaluate: (expression, signal) =>
			awaitWithSignal(
				evaluation(() => view.evaluate(expression)),
				signal,
			),
		async evaluateIn(contextId, expression, signal) {
			const evaluated = await send(
				"Runtime.evaluate",
				{ contextId, expression, returnByValue: true },
				signal,
			);
			if (evaluated["exceptionDetails"] !== undefined)
				throw new Error("Isolated-world evaluation failed");
			return returnedValue(evaluated);
		},
		on: (event, listener) =>
			view.addEventListener(event, ({ data }) => listener(data)),
		close: () => view.close(),
	};
}

// The value a Runtime command returned by value.
export function returnedValue(response: JsonObject): JsonValue | undefined {
	const result = response["result"];
	return isJsonObject(result) ? result["value"] : undefined;
}

// Starts each call once the one before it has settled, however it did.
function inTurn() {
	let previous: Promise<unknown> = Promise.resolve();
	return <T>(call: () => Promise<T>): Promise<T> => {
		const next = previous.then(call);
		previous = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	};
}

const fetchPatterns = ["http://*", "https://*"].map((urlPattern) => ({
	urlPattern,
	requestStage: "Request",
}));

// Readies a tab for its first render. Chrome sends nothing itself: every
// http(s) request pauses for the relay, other schemes and service workers
// are refused, and page scripts lose the APIs that open connections of
// their own. Downloads are denied.
export async function configure(tab: Tab, userAgent: string) {
	const signal = AbortSignal.timeout(commandMs);
	await tab.send("Network.enable", {}, signal);
	await tab.send(
		"Network.setBlockedURLs",
		{ urls: ["ws://*", "wss://*", "file://*", "ftp://*"] },
		signal,
	);
	await tab.send("Network.setBypassServiceWorker", { bypass: true }, signal);
	await tab.send("Network.setUserAgentOverride", { userAgent }, signal);
	await tab.send("Fetch.enable", { patterns: fetchPatterns }, signal);
	await tab.send("Page.enable", {}, signal);
	await tab.send(
		"Page.addScriptToEvaluateOnNewDocument",
		{ source: blockerSource },
		signal,
	);
	await tab.send("Browser.setDownloadBehavior", { behavior: "deny" }, signal);
	// Exactly the viewport: the window around it would take its own share.
	await tab.send(
		"Emulation.setDeviceMetricsOverride",
		{ ...viewport, deviceScaleFactor: 1, mobile: false },
		signal,
	);
}
