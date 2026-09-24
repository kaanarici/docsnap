import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";

// How an OCR helper runs. Helpers parse untrusted bytes outside any browser
// sandbox, so on macOS each runs under sandbox-exec with a profile that
// allows what any process may do, then takes away what a helper does not
// need to turn the bytes on its stdin into text on its stdout. Wherever it
// runs, a helper gets only the environment it needs: the caller's may hold
// secrets.

export type HelperCommand = { argv: string[]; env: Record<string, string> };

export const osascript = "/usr/bin/osascript";
const sandboxExec = "/usr/bin/sandbox-exec";

export function canSandbox() {
	return process.platform === "darwin" && existsSync(sandboxExec);
}

// The system's own files: frameworks, the dyld cache, and Vision's models
// under /System, libraries and data under /usr, time zones, and the random
// devices. osascript reads its own folder to make its main bundle, and no
// process starts without the root.
const systemFiles = [
	'(literal "/")',
	'(subpath "/System")',
	'(subpath "/Library/Apple")',
	'(subpath "/usr/bin")',
	'(subpath "/usr/lib")',
	'(subpath "/usr/share")',
	'(subpath "/private/var/db/timezone")',
	'(literal "/dev/null")',
	'(literal "/dev/random")',
	'(literal "/dev/urandom")',
].join(" ");

// Preferences the frameworks read: the global domain, osascript's, and the
// accessibility settings AppKit consults to draw a PDF page.
const frameworkPreferences = [
	"kCFPreferencesAnyApplication",
	"com.apple.osascript",
	"com.apple.universalaccess",
	"com.apple.Accessibility",
]
	.map((domain) => `"${domain}"`)
	.join(" ");

// A helper's profile: it reads the system's files and `readable`, and
// writes `writable`. Paths arrive as parameters, EXECUTABLE the helper's.
function profile(readable: string, writable = "") {
	return [
		"(version 1)",
		"(allow default)",
		// No network, no other process started or signalled, and no other
		// app acting for it: an Apple Event could have Terminal run a command,
		// and LaunchServices could open a URL in the browser.
		"(deny network* process-fork appleevent-send lsopen)",
		'(deny process-exec (require-not (literal (param "EXECUTABLE"))))',
		"(deny signal (require-not (target self)))",
		// Nothing of the user's to read: not their files, the input arrives on
		// stdin; not their clipboard; not other apps' preferences, which a
		// daemon would read for it; not the arguments and environment of other
		// processes, DocSnap's among them. Any path's metadata stays visible,
		// as resolving paths needs; a folder's listing does not.
		`(deny file-read* (require-not (require-any ${systemFiles} ${readable})))`,
		"(allow file-read-metadata)",
		'(deny mach-lookup (global-name "com.apple.pasteboard.1"))',
		`(deny user-preference-read (require-not (preference-domain ${frameworkPreferences})))`,
		// macOS gives out another process's arguments if either rule allows.
		"(deny process-info* (require-not (target self)))",
		'(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
		`(deny file-write* (require-not (require-any (literal "/dev/null") ${writable})))`,
	].join("\n");
}

// Vision's helper has a home of its own, which it reads and writes: Vision
// compiles its models there the first time it runs.
const visionProfile = profile(
	'(subpath (param "HELPER_HOME"))',
	'(subpath (param "HELPER_HOME"))',
);

// tesseract reads its install, less the configuration and data other
// programs keep there, and writes nothing.
const tesseractProfile = profile(
	`(require-all (subpath (param "PREFIX"))
		(require-not (subpath (string-append (param "PREFIX") "/etc")))
		(require-not (subpath (string-append (param "PREFIX") "/var"))))`,
);

// osascript running a JavaScript for Automation script under the sandbox.
// CFFIXED_USER_HOME, and HOME for code that reads that instead, have Apple's
// frameworks take the helper's home for the user's, so that is where Vision
// caches its models.
export async function visionHelper(
	script: string,
	args: string[],
): Promise<HelperCommand> {
	const home = await helperHome();
	return {
		argv: [
			sandboxExec,
			"-D",
			`EXECUTABLE=${osascript}`,
			"-D",
			`HELPER_HOME=${home}`,
			"-p",
			visionProfile,
			osascript,
			"-l",
			"JavaScript",
			"-e",
			script,
			...args,
		],
		env: { HOME: home, CFFIXED_USER_HOME: home },
	};
}

// ~/Library/Caches/docsnap/ocr, made once per process and named by its real
// path, which is what the sandbox matches.
let madeHome: Promise<string> | undefined;
function helperHome() {
	const path = join(homedir(), "Library", "Caches", "docsnap", "ocr");
	madeHome ??= mkdir(path, { recursive: true }).then(() => realpath(path));
	return madeHome;
}

// tesseract reading an image on stdin and printing its words as TSV. On
// macOS it runs under the sandbox, reading its install: /opt/homebrew for
// /opt/homebrew/bin/tesseract, where its libraries and language data are.
// Elsewhere nothing confines it: it runs as the user, with the user's files
// and network, and only its environment is cut to its own settings.
export async function tesseractHelper(): Promise<HelperCommand> {
	const found = Bun.which("tesseract");
	if (!found) throw new Error("OCR failed: tesseract is not installed");
	const args = ["stdin", "stdout", "tsv"];
	const env = Object.fromEntries(
		["TESSDATA_PREFIX", "OMP_THREAD_LIMIT"].flatMap((name) => {
			const value = process.env[name];
			return value === undefined ? [] : [[name, value]];
		}),
	);
	if (!canSandbox()) return { argv: [found, ...args], env };
	const executable = await realpath(found);
	const prefix = await realpath(dirname(dirname(found)));
	if (!relative(prefix, await realpath(homedir())).startsWith(".."))
		throw new Error(
			`OCR failed: tesseract is installed in ${prefix}, which holds the home folder its sandbox may not read`,
		);
	return {
		argv: [
			sandboxExec,
			"-D",
			`EXECUTABLE=${executable}`,
			"-D",
			`PREFIX=${prefix}`,
			"-p",
			tesseractProfile,
			executable,
			...args,
		],
		env,
	};
}
