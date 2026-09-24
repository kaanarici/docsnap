import { beforeFirst } from "./text.ts";

// What a response holds, from its Content-Type header and its leading bytes.
// Servers mislabel files often enough (octet-stream JSON, text/plain images)
// that neither source decides alone.

// The media type a Content-Type header names: lowercased, no parameters.
export function mediaType(contentType: string | null | undefined): string {
	return beforeFirst(contentType ?? "", ";")
		.trim()
		.toLowerCase();
}

type Signature = [type: string, matches: (bytes: Uint8Array) => boolean];

// Formats DocSnap reads (documents, images) and the ones it most often has
// to refuse by name (media, archives, fonts, databases).
const signatures: Signature[] = [
	["application/pdf", (b) => ascii(b, 0, "%PDF-")],
	["application/rtf", (b) => ascii(b, 0, "{\\rtf")],
	[
		"application/x-ole-storage",
		(b) => bytesAt(b, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
	],
	[
		"application/zip",
		(b) => ascii(b, 0, "PK\x03\x04") || ascii(b, 0, "PK\x05\x06"),
	],
	[
		"image/png",
		(b) => bytesAt(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	],
	["image/jpeg", (b) => bytesAt(b, 0, [0xff, 0xd8, 0xff])],
	["image/gif", (b) => ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a")],
	["image/webp", (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")],
	// "BM" alone starts plenty of text; the DIB header size confirms it.
	[
		"image/bmp",
		(b) =>
			ascii(b, 0, "BM") &&
			[12, 40, 52, 56, 108, 124].includes((b[14] ?? 0) | ((b[15] ?? 0) << 8)),
	],
	["image/tiff", (b) => ascii(b, 0, "II*\0") || ascii(b, 0, "MM\0*")],
	["image/avif", (b) => ascii(b, 4, "ftypavif") || ascii(b, 4, "ftypavis")],
	[
		"image/heic",
		(b) =>
			ascii(b, 4, "ftyp") &&
			/^(?:hei[cmsx]|hev[cmsx]|mif1|msf1)$/.test(text(b, 8, 4)),
	],
	["video/mp4", (b) => ascii(b, 4, "ftyp")],
	// Text can start with "ID3"; a tag header has a version byte and a zero.
	[
		"audio/mpeg",
		(b) =>
			ascii(b, 0, "ID3") && (b[3] ?? 0) >= 2 && (b[3] ?? 0) <= 4 && b[4] === 0,
	],
	["audio/ogg", (b) => ascii(b, 0, "OggS")],
	["audio/flac", (b) => ascii(b, 0, "fLaC")],
	["audio/wav", (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WAVE")],
	["video/x-msvideo", (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "AVI ")],
	["video/webm", (b) => bytesAt(b, 0, [0x1a, 0x45, 0xdf, 0xa3])],
	["application/gzip", (b) => bytesAt(b, 0, [0x1f, 0x8b, 0x08])],
	["application/x-7z-compressed", (b) => ascii(b, 0, "7z\xbc\xaf\x27\x1c")],
	["application/vnd.rar", (b) => ascii(b, 0, "Rar!\x1a\x07")],
	["application/x-xz", (b) => ascii(b, 0, "\xfd7zXZ\0")],
	["application/zstd", (b) => bytesAt(b, 0, [0x28, 0xb5, 0x2f, 0xfd])],
	[
		"application/x-tar",
		(b) => ascii(b, 257, "ustar\0") || ascii(b, 257, "ustar  \0"),
	],
	["application/wasm", (b) => ascii(b, 0, "\0asm")],
	["font/woff", (b) => ascii(b, 0, "wOFF")],
	["font/woff2", (b) => ascii(b, 0, "wOF2")],
	["application/vnd.sqlite3", (b) => ascii(b, 0, "SQLite format 3\0")],
];

// The media type a payload's leading bytes identify, if any.
export function sniffMediaType(bytes: Uint8Array): string | undefined {
	return signatures.find(([, matches]) => matches(bytes))?.[0];
}

// Raster images DocSnap reads: Bun.Image decodes their headers.
const rasterImageTypes = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/bmp",
	"image/tiff",
	"image/avif",
	"image/heic",
]);

export function isRasterImageType(type: string): boolean {
	return rasterImageTypes.has(type);
}

// Binary rather than text: a NUL byte in the first 8000 bytes, the test git
// uses, unless a byte-order mark says the text is UTF-16 or UTF-32.
export function looksBinary(bytes: Uint8Array): boolean {
	if (
		bytesAt(bytes, 0, [0xff, 0xfe]) ||
		bytesAt(bytes, 0, [0xfe, 0xff]) ||
		bytesAt(bytes, 0, [0, 0, 0xfe, 0xff])
	)
		return false;
	return bytes.subarray(0, 8000).includes(0);
}

function ascii(bytes: Uint8Array, offset: number, value: string) {
	for (let index = 0; index < value.length; index++)
		if (bytes[offset + index] !== value.charCodeAt(index)) return false;
	return true;
}

function bytesAt(bytes: Uint8Array, offset: number, values: number[]) {
	return values.every((value, index) => bytes[offset + index] === value);
}

function text(bytes: Uint8Array, offset: number, length: number) {
	return String.fromCharCode(...bytes.subarray(offset, offset + length));
}
