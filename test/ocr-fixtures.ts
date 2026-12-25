// Images and scanned PDF pages with known text, drawn by AppKit and PDFKit.
// macOS only, like the Vision OCR they exercise.

const script = `
ObjC.import("AppKit");
ObjC.import("Quartz");
function picture(text) {
	const width = 1200, height = 420;
	// Two pixels a point on every Mac, whatever its screen.
	const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
		null, width * 2, height * 2, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
	bitmap.size = $.NSMakeSize(width, height);
	$.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap));
	$.NSColor.whiteColor.setFill;
	$.NSRectFill($.NSMakeRect(0, 0, width, height));
	const attributes = $.NSMutableDictionary.alloc.init;
	attributes.setObjectForKey($.NSFont.systemFontOfSize(34), $.NSFontAttributeName);
	attributes.setObjectForKey($.NSColor.blackColor, $.NSForegroundColorAttributeName);
	$(text).drawInRectWithAttributes($.NSMakeRect(40, 40, width - 80, height - 80), attributes);
	return bitmap;
}
function run(argv) {
	const [kind, text] = argv;
	const out = $.NSFileHandle.fileHandleWithStandardOutput;
	const bitmap = picture(text);
	if (kind === "png") {
		out.writeData(bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()));
		return;
	}
	// The PDF on stdin, or a new one, with the picture as a scanned last page.
	const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
	const image = $.NSImage.alloc.initWithSize(bitmap.size);
	image.addRepresentation(bitmap);
	const pdf = input.length > 0 ? $.PDFDocument.alloc.initWithData(input) : $.PDFDocument.alloc.init;
	pdf.insertPageAtIndex($.PDFPage.alloc.initWithImage(image), pdf.pageCount);
	out.writeData(pdf.dataRepresentation);
}
`;

async function draw(
	kind: "png" | "pdf",
	text: string,
	input: Uint8Array<ArrayBuffer> = new Uint8Array(),
) {
	const child = Bun.spawn(
		["/usr/bin/osascript", "-l", "JavaScript", "-e", script, kind, text],
		{ stdin: input, stdout: "pipe", stderr: "pipe" },
	);
	const [bytes, stderr, code] = await Promise.all([
		new Response(child.stdout).bytes(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`fixture drawing failed: ${stderr}`);
	return bytes;
}

export const textImage = (text: string) => draw("png", text);

// A PDF with a scanned page of text appended, to a new PDF or to pdf.
export const withScannedPage = (text: string, pdf?: Uint8Array<ArrayBuffer>) =>
	draw("pdf", text, pdf);
