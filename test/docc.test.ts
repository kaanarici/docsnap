import { expect, onTestFinished, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { buildPipelineConfig } from "../src/core/config.ts";
import { runPipeline } from "../src/core/pipeline.ts";
import { summaryOutcome } from "../src/report/summary.ts";
import { setTestEnv, tempDir } from "./fixtures.ts";

const shell = `<!doctype html><html><head><title>Documentation</title></head><body><div id="app"></div><script src="/js/chunk-vendors.abc123.js"></script><script src="/js/index.def456.js"></script></body></html>`;

const kit = {
	schemaVersion: { major: 0, minor: 3, patch: 0 },
	metadata: { title: "Kit", roleHeading: "Framework" },
	abstract: [{ type: "text", text: "Build things with Kit." }],
	primaryContentSections: [
		{
			kind: "content",
			content: [
				{ type: "heading", level: 2, text: "Overview", anchor: "Overview" },
				{
					type: "paragraph",
					inlineContent: [
						{ type: "text", text: "Kit provides " },
						{ type: "codeVoice", code: "Widget" },
						{ type: "text", text: " and friends. See " },
						{
							type: "reference",
							identifier: "doc://kit/documentation/kit/widget",
							isActive: true,
						},
						{ type: "text", text: "." },
					],
				},
				{
					type: "codeListing",
					syntax: "swift",
					code: ["let widget = Widget()", "widget.render()"],
				},
				{
					type: "unorderedList",
					items: [
						{
							content: [
								{
									type: "paragraph",
									inlineContent: [{ type: "text", text: "First" }],
								},
							],
						},
						{
							content: [
								{
									type: "paragraph",
									inlineContent: [{ type: "text", text: "Second" }],
								},
							],
						},
					],
				},
				{
					type: "aside",
					style: "note",
					name: "Note",
					content: [
						{
							type: "paragraph",
							inlineContent: [{ type: "text", text: "Read the widget page." }],
						},
					],
				},
			],
		},
	],
	topicSections: [
		{ title: "Views", identifiers: ["doc://kit/documentation/kit/widget"] },
	],
	references: {
		"doc://kit/documentation/kit/widget": {
			title: "Widget",
			url: "/documentation/kit/widget",
			abstract: [{ type: "text", text: "A widget." }],
		},
	},
};

const widget = {
	metadata: { title: "Widget", roleHeading: "Structure" },
	abstract: [{ type: "text", text: "A widget." }],
	primaryContentSections: [
		{
			kind: "declarations",
			declarations: [
				{
					languages: ["swift"],
					tokens: [{ text: "struct " }, { text: "Widget" }],
				},
			],
		},
		{
			kind: "content",
			content: [
				{
					type: "paragraph",
					inlineContent: [
						{
							type: "text",
							text: "Widgets render themselves on every platform Kit supports, using the same declarative description each time.",
						},
					],
				},
			],
		},
	],
};

function serveDocc() {
	const requests: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /\n");
			if (path === "/documentation/kit" || path === "/documentation/kit/widget")
				return new Response(shell, {
					headers: { "content-type": "text/html" },
				});
			const json =
				path === "/data/documentation/kit.json"
					? kit
					: path === "/data/documentation/kit/widget.json"
						? widget
						: undefined;
			if (json) return Response.json(json);
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	setTestEnv("DOCSNAP_ALLOW_TEST_HOST", origin);
	return { origin, requests };
}

test("captures a DocC site from its render JSON without a browser", async () => {
	const { origin, requests } = serveDocc();
	setTestEnv("DOCSNAP_CHROME_PATH", "/nonexistent/chrome");
	const outDir = await tempDir("docc");
	const result = await runPipeline(
		buildPipelineConfig({
			seedUrl: `${origin}/documentation/kit`,
			outDir,
			max: 3,
			cache: false,
		}),
	);
	expect(result.summary).toMatchObject({ ok: true, written: 2, failed: 0 });
	expect(result.summary.render).toBeUndefined();
	const records = (await readFile(`${outDir}/manifest.jsonl`, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(
		records.map((record) => [record.url, record.sourceUrl, record.adapter]),
	).toEqual([
		[
			`${origin}/documentation/kit`,
			`${origin}/data/documentation/kit.json`,
			"docc",
		],
		[
			`${origin}/documentation/kit/widget`,
			`${origin}/data/documentation/kit/widget.json`,
			"docc",
		],
	]);
	const index = await readFile(`${outDir}/index.md`, "utf8");
	for (const expected of [
		"**Framework**",
		"# Kit",
		"Build things with Kit.",
		"## Overview",
		"Kit provides `Widget` and friends. See [Widget](./widget.md).",
		"```swift\nlet widget = Widget()\nwidget.render()\n```",
		"- First\n- Second",
		"> **Note**",
		"## Topics",
		"### Views",
		"- [Widget](./widget.md): A widget.",
	]) {
		expect(index).toContain(expected);
	}
	expect(await readFile(`${outDir}/widget.md`, "utf8")).toContain(
		"```swift\nstruct Widget\n```",
	);
	expect(
		requests.filter((path) => path.startsWith("/tutorials/")),
	).toHaveLength(2);
});

test("reports app shells without launching Chrome unless --render is passed", async () => {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/robots.txt")
				return new Response("User-agent: *\nAllow: /\n");
			if (path === "/app")
				return new Response(
					`<html><head><title>App</title></head><body><div id="__next"></div><script src="/app.js"></script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			return new Response("missing", { status: 404 });
		},
	});
	onTestFinished(() => server.stop(true));
	const origin = server.url.origin;
	setTestEnv("DOCSNAP_ALLOW_TEST_HOST", origin);
	setTestEnv("DOCSNAP_CHROME_PATH", "/nonexistent/chrome");
	const config = (outDir: string, render: boolean) =>
		buildPipelineConfig({
			seedUrl: `${origin}/app`,
			outDir,
			pageOnly: true,
			cache: false,
			render,
		});

	const withoutRender = await runPipeline(
		config(await tempDir("shell-no-render"), false),
	);
	expect(withoutRender.summary).toMatchObject({
		ok: false,
		written: 0,
		byFailureKind: { app_shell: 1 },
	});
	expect(withoutRender.summary.render).toBeUndefined();
	const outcome = summaryOutcome(withoutRender.summary);
	expect(outcome.next).toContain("--render");
	expect(outcome.warnings.join("\n")).toContain("--render");

	const withRender = await runPipeline(
		config(await tempDir("shell-render"), true),
	);
	expect(withRender.summary.render?.unavailable).toBeDefined();
	expect(summaryOutcome(withRender.summary).next).not.toContain("--render");
});
