import { beforeAll, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FetchedUrl } from "../src/core/types.ts";
import { extractDocument } from "../src/extract/document.ts";
import {
	ocrEngine,
	recognizeImage,
	tesseractPage,
	visionPage,
} from "../src/extract/ocr.ts";
import { visionHelper } from "../src/extract/ocr-sandbox.ts";
import { read } from "../src/index.ts";
import { textPdf } from "./document-binaries.ts";
import { serve, tempDir } from "./fixtures.ts";
import { textImage, withScannedPage } from "./ocr-fixtures.ts";

const onMac = process.platform === "darwin";
const sentence =
	"Install the widget, then call Widget.start before rendering anything.";

function fetchedDocument(bytes: Uint8Array, path: string): FetchedUrl {
	const url = `https://documents.example/${path}`;
	return {
		source: "seed",
		wasSeed: true,
		result: {
			ok: true,
			url,
			finalUrl: url,
			status: 200,
			contentType: "application/octet-stream",
			body: "",
			document: bytes,
		},
	};
}

test("keeps Vision's reading order, joining level lines and breaking wide gaps", () => {
	// [text, confidence, x, y, width, height]; y is the bottom edge from below.
	const line = (
		text: string,
		x: number,
		top: number,
		height = 0.04,
	): [string, number, number, number, number, number] => [
		text,
		1,
		x,
		1 - top - height,
		0.3,
		height,
	];
	const page = visionPage([
		// A tall margin stamp beside the first lines stands on its own.
		["178-10003", 0.5, 0.02, 0.6, 0.06, 0.3],
		line("Name", 0.1, 0.1),
		line("Value", 0.5, 0.101),
		// Double spacing is this page's usual gap: no paragraph break.
		line("continues here", 0.1, 0.18),
		line("and here", 0.1, 0.26),
		line("Second paragraph", 0.1, 0.5),
		// Back up the page: the next column.
		line("Right column", 0.6, 0.1),
	]);
	expect(page.text).toBe(
		"178-10003\n\nName Value\ncontinues here\nand here\n\nSecond paragraph\n\nRight column",
	);
	expect(page.confidence).toBeCloseTo(6.5 / 7);
});

test("joins tesseract words into lines and paragraphs", () => {
	const row = (block: number, par: number, line: number, text: string) =>
		`5\t1\t${block}\t${par}\t${line}\t1\t0\t0\t10\t10\t90\t${text}`;
	const tsv = [
		"level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
		"1\t1\t0\t0\t0\t0\t0\t0\t100\t100\t-1\t",
		row(1, 1, 1, "Hello"),
		row(1, 1, 1, "world"),
		row(1, 1, 2, "again"),
		row(2, 1, 1, "Next"),
	].join("\n");
	expect(tesseractPage(tsv)).toEqual({
		text: "Hello world\nagain\n\nNext",
		confidence: 0.9,
	});
});

describe.skipIf(!onMac)("Vision OCR", () => {
	// Vision compiles its models the first time it runs on a machine, and
	// after each macOS update; that time is not what these tests measure.
	beforeAll(async () => {
		await recognizeImage(await textImage(sentence));
	}, 300_000);

	test("reads an image's format, size, and text", async () => {
		const png = await textImage(sentence);
		const { origin } = serve((path) =>
			path === "/shot.png" ? new Response(png) : undefined,
		);
		const page = await read(`${origin}/shot.png`, { render: "never" });
		if (!page.ok) throw new Error(page.error);
		expect(page).toMatchObject({
			kind: "image",
			title: "shot.png",
			data: { format: "png", width: 2400, height: 840 },
		});
		expect(page.markdown).toStartWith(
			`# shot.png {#shotpng}\n\n![shot.png](${origin}/shot.png)\n\n`,
		);
		expect(page.markdown).toContain("Install the widget");
		expect(page.qualityReasons).toEqual([]);
		expect(page.warnings).toEqual(["text read by OCR (Apple Vision)"]);
		expect(page.images).toEqual([
			{ url: `${origin}/shot.png`, alt: "shot.png" },
		]);

		const plain = await read(`${origin}/shot.png`, {
			render: "never",
			ocr: false,
		});
		expect(plain).toMatchObject({
			ok: true,
			markdown: `# shot.png {#shotpng}\n\n![shot.png](${origin}/shot.png)`,
			qualityReasons: [],
		});
	}, 20_000);

	test("reads scanned PDF pages in order between native ones", async () => {
		const native = textPdf(
			"Native page text that the PDF itself carries for this test. ".repeat(12),
		);
		const mixed = await withScannedPage(sentence, native);
		const record = await extractDocument(fetchedDocument(mixed, "mixed.pdf"));
		if (!record.ok) throw new Error(record.error);
		expect(record.markdown.indexOf("Native page text")).toBeGreaterThanOrEqual(
			0,
		);
		expect(record.markdown.indexOf("Install the widget")).toBeGreaterThan(
			record.markdown.indexOf("Native page text"),
		);
		expect(record.warnings).toEqual([
			"PDF pages 2 of 2 read by OCR (Apple Vision)",
		]);
		// A crawl keeps the whole document now that every page was read.
		expect(
			await extractDocument(fetchedDocument(mixed, "mixed.pdf"), {
				partial: false,
			}),
		).toMatchObject({ ok: true });
	}, 20_000);

	test("a wholly scanned PDF reads as its recognized text", async () => {
		const scanned = await withScannedPage(sentence);
		const record = await extractDocument(fetchedDocument(scanned, "scan.pdf"));
		expect(record).toMatchObject({ ok: true, kind: "binary" });
		if (record.ok) expect(record.markdown).toContain("Widget.start");
	}, 20_000);

	test("names the engine that would run", () => {
		expect(ocrEngine("image")).toBe("vision");
		expect(ocrEngine("pdf")).toBe("vision");
	});
});

describe.skipIf(!onMac)("OCR helper sandbox", () => {
	test("a helper reads its input but not the user's files, network, or environment", async () => {
		const folder = await tempDir("ocr-sandbox");
		const secret = join(folder, "secret.txt");
		await writeFile(secret, "the user's secret");
		const server = serve(() => new Response("reached"));
		// Reports what the helper reaches, run in place of the OCR script.
		const probe = `
ObjC.import("Foundation");
function run([secret, folder, url]) {
	const files = $.NSFileManager.defaultManager;
	const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
	return JSON.stringify({
		input: ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, 4)),
		systemFile: !$.NSData.dataWithContentsOfFile("/System/Library/CoreServices/SystemVersion.plist").isNil(),
		secretExists: files.fileExistsAtPath(secret),
		secret: !$.NSData.dataWithContentsOfFile(secret).isNil(),
		listing: !files.contentsOfDirectoryAtPathError(folder, $()).isNil(),
		written: files.createFileAtPathContentsAttributes(folder + "/written", $(), $()),
		fetched: !$.NSData.dataWithContentsOfURL($.NSURL.URLWithString(url)).isNil(),
		environment: Object.keys(ObjC.deepUnwrap($.NSProcessInfo.processInfo.environment)),
	});
}`;
		const helper = await visionHelper(probe, [secret, folder, server.origin]);
		const child = Bun.spawn(helper.argv, {
			env: helper.env,
			stdin: new TextEncoder().encode("page bytes"),
			stdout: "pipe",
		});
		const reached = JSON.parse(await new Response(child.stdout).text());
		expect(reached).toMatchObject({
			input: "page bytes",
			systemFile: true,
			secretExists: true,
			secret: false,
			listing: false,
			written: false,
			fetched: false,
		});
		expect(reached.environment).not.toContain("PATH");
		expect(server.requests).toEqual([]);
	}, 20_000);
});

describe.skipIf(!onMac || !Bun.which("tesseract"))("tesseract OCR", () => {
	test("reads an image's text", async () => {
		const result = await recognizeImage(
			await textImage(sentence),
			undefined,
			"tesseract",
		);
		expect(result?.engine).toBe("tesseract");
		expect(result?.pages.get(0)?.text).toContain("Install the widget");
	}, 20_000);
});
