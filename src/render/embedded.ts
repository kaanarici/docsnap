import { z } from "zod";
import { isJsonObject, type JsonValue, parseWith } from "../core/json.ts";
import { returnedValue, type Tab } from "./browser.ts";
import {
	attachFrameSource,
	attachShadowSource,
	frameShownSource,
	renderedPageExpression,
	renderedPageSchema,
} from "./page.ts";
import type { Run } from "./run.ts";

// Embedded content read through DocSnap's isolated worlds.
const maxEmbeddedFrames = 8;
const maxClosedShadowRoots = 32;

type FrameTree = {
	frame: { id: string; securityOrigin?: string | undefined };
	childFrames?: FrameTree[] | undefined;
};
const frameTreeSchema: z.ZodType<FrameTree> = z.lazy(() =>
	z.object({
		frame: z.object({
			id: z.string(),
			securityOrigin: z.string().exactOptional(),
		}),
		childFrames: z.array(frameTreeSchema).exactOptional(),
	}),
);
// The CDP results read here, as far as they are read.
const frameTreeResult = z.object({ frameTree: frameTreeSchema });
const frameOwnerResult = z.object({ backendNodeId: z.number() });
const isolatedWorldResult = z.object({ executionContextId: z.number() });
const resolvedNodeResult = z.object({
	object: z.object({ objectId: z.string() }),
});

// The frames the page's own serializer cannot reach: see framePlan.
type FramePlan = {
	main: string;
	separate: Array<{ id: string; host: string }>;
	rootOf: Map<string, string>;
};

// A frame's DocSnap world, created on first use.
type Worlds = (frameId: string) => Promise<number>;

// What was attached, and the main frame's world, which sees all of it.
type Embedded = {
	world: number;
	frames: number;
	closedShadowRoots: number;
};

// Chrome keeps every frame in the page's renderer, so a cross-origin
// frame is readable from an isolated world of its own. Each is
// serialized there, deepest first, and its HTML attached to its <iframe>
// in the world that serializes the parent document. Closed shadow roots,
// found through the pierced DOM, are attached to their hosts the same
// way. Page scripts never see these worlds. Undefined when nothing was
// attached.
export async function attachEmbedded(
	tab: Tab,
	run: Run,
	closedHosts: number,
	maxBytes: number,
): Promise<Embedded | undefined> {
	const { signal } = run;
	const tree = parseWith(
		frameTreeResult,
		await tab.send("Page.getFrameTree", {}, signal).catch(() => ({})),
	);
	if (!tree) return;
	const plan = framePlan(tree.frameTree);
	if (!plan.separate.length && closedHosts === 0) return;
	const world = isolatedWorlds(tab, signal);
	const closedShadowRoots =
		closedHosts > 0 ? await attachShadowRoots(tab, plan, world, signal) : 0;
	const frames = await attachFrames(tab, run, plan, world, maxBytes);
	if (!frames && !closedShadowRoots) return;
	return { world: await world(plan.main), frames, closedShadowRoots };
}

// Attaches each closed shadow root to its host, in the world that
// serializes the host's document. Returns how many it attached.
async function attachShadowRoots(
	tab: Tab,
	plan: FramePlan,
	world: Worlds,
	signal: AbortSignal,
) {
	const pierced = await tab.send(
		"DOM.getDocument",
		{ depth: -1, pierce: true },
		signal,
	);
	let attached = 0;
	for (const { host, root, frame } of closedRoots(pierced["root"], plan.main)) {
		const done = await attempt(signal, async () => {
			const context = await world(plan.rootOf.get(frame) ?? plan.main);
			const [hostObject, rootObject] = await Promise.all([
				resolveNode(tab, host, context, signal),
				resolveNode(tab, root, context, signal),
			]);
			await tab.send(
				"Runtime.callFunctionOn",
				{
					objectId: hostObject,
					functionDeclaration: attachShadowSource,
					arguments: [{ objectId: rootObject }],
				},
				signal,
			);
			return true;
		});
		if (done) attached++;
	}
	return attached;
}

// Attaches each shown cross-origin frame's HTML to its <iframe>. Frames
// share half the page's byte limit. Returns how many it attached.
async function attachFrames(
	tab: Tab,
	run: Run,
	plan: FramePlan,
	world: Worlds,
	maxBytes: number,
) {
	const { report, signal } = run;
	let attached = 0;
	let budget = Math.floor(maxBytes / 2);
	for (const frame of plan.separate.slice(0, maxEmbeddedFrames)) {
		const done = await attempt(signal, async () => {
			const owner = parseWith(
				frameOwnerResult,
				await tab.send("DOM.getFrameOwner", { frameId: frame.id }, signal),
			);
			if (!owner) return false;
			const ownerObject = await resolveNode(
				tab,
				owner.backendNodeId,
				await world(frame.host),
				signal,
			);
			const shown = await tab.send(
				"Runtime.callFunctionOn",
				{
					objectId: ownerObject,
					functionDeclaration: frameShownSource,
					returnByValue: true,
				},
				signal,
			);
			if (returnedValue(shown) !== true) return false;
			const page = parseWith(
				renderedPageSchema,
				await tab.evaluateIn(
					await world(frame.id),
					renderedPageExpression(budget),
					signal,
				),
			);
			if (!page?.html || page.exceeded) {
				report.truncated ||= Boolean(page?.exceeded);
				return false;
			}
			budget -= page.bytes;
			await tab.send(
				"Runtime.callFunctionOn",
				{
					objectId: ownerObject,
					functionDeclaration: attachFrameSource,
					arguments: [{ value: page.html }],
				},
				signal,
			);
			return true;
		});
		if (done) attached++;
	}
	if (plan.separate.length > maxEmbeddedFrames) report.truncated = true;
	return attached;
}

// One attachment; a failure skips it, unless the render was aborted.
async function attempt(signal: AbortSignal, task: () => Promise<boolean>) {
	try {
		return await task();
	} catch (error) {
		if (signal.aborted) throw error;
		return false;
	}
}

function isolatedWorlds(tab: Tab, signal: AbortSignal): Worlds {
	const worlds = new Map<string, Promise<number>>();
	return (frameId) => {
		let world = worlds.get(frameId);
		if (!world) {
			world = isolatedWorld(tab, frameId, signal);
			worlds.set(frameId, world);
		}
		return world;
	};
}

async function isolatedWorld(tab: Tab, frameId: string, signal: AbortSignal) {
	const world = parseWith(
		isolatedWorldResult,
		await tab.send(
			"Page.createIsolatedWorld",
			{ frameId, worldName: "docsnap" },
			signal,
		),
	);
	if (!world) throw new Error("No isolated world");
	return world.executionContextId;
}

async function resolveNode(
	tab: Tab,
	backendNodeId: number,
	executionContextId: number,
	signal: AbortSignal,
) {
	const resolved = parseWith(
		resolvedNodeResult,
		await tab.send(
			"DOM.resolveNode",
			{ backendNodeId, executionContextId },
			signal,
		),
	);
	if (!resolved) throw new Error("Node not resolved");
	return resolved.object.objectId;
}

// Frames the page's own serializer cannot reach because they are
// cross-origin to their parent, deepest first so a frame holds its own
// embeds before it is serialized. host is the frame whose world serializes
// the parent document; rootOf maps every frame to that serializing frame.
function framePlan(tree: FrameTree): FramePlan {
	const main = tree.frame.id;
	const separate: FramePlan["separate"] = [];
	const rootOf = new Map([[main, main]]);
	const visit = (parent: FrameTree, root: string, origin: string) => {
		for (const child of parent.childFrames ?? []) {
			const { id, securityOrigin = "" } = child.frame;
			const own = securityOrigin !== origin;
			rootOf.set(id, own ? id : root);
			visit(child, own ? id : root, securityOrigin);
			if (own) separate.push({ id, host: root });
		}
	};
	visit(tree, main, tree.frame.securityOrigin ?? "");
	return { main, separate, rootOf };
}

// Closed shadow roots in a pierced DOM tree, each with the frame whose
// document holds its host. The tree can be as large as the page, so it is
// walked as it is rather than parsed.
function closedRoots(document: JsonValue | undefined, mainFrame: string) {
	const found: Array<{ host: number; root: number; frame: string }> = [];
	const stack: Array<[JsonValue | undefined, string]> = [[document, mainFrame]];
	for (
		let next = stack.pop();
		next && found.length < maxClosedShadowRoots;
		next = stack.pop()
	) {
		const [node, frame] = next;
		if (!isJsonObject(node)) continue;
		for (const shadow of list(node["shadowRoots"])) {
			if (!isJsonObject(shadow) || shadow["shadowRootType"] === "user-agent")
				continue;
			const host = node["backendNodeId"];
			const root = shadow["backendNodeId"];
			if (
				shadow["shadowRootType"] === "closed" &&
				typeof host === "number" &&
				typeof root === "number"
			)
				found.push({ host, root, frame });
			stack.push([shadow, frame]);
		}
		const frameId = node["frameId"];
		if (node["contentDocument"])
			stack.push([
				node["contentDocument"],
				typeof frameId === "string" ? frameId : frame,
			]);
		for (const child of list(node["children"])) stack.push([child, frame]);
	}
	return found;
}

function list(value: JsonValue | undefined): JsonValue[] {
	return Array.isArray(value) ? value : [];
}
