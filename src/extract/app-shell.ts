import { whitespaceKey, wordCount } from "../core/text.ts";

const appMountIds = [
	"app",
	"root",
	"__next",
	"__nuxt",
	"__docusaurus",
	"___gatsby",
];
const appMountIdSource = `(?:${appMountIds.join("|")})`;
const appMountIdMarker = `id=["']${appMountIdSource}["']`;
const appMountSelector = appMountIds.map((id) => `#${id}`).join(",");
export const appShellDom = {
	mount: appMountSelector,
	primary: "app-root,main,[role=main],article",
	meaningful: "h1,h2,h3,article,pre,table,[role=main]",
	loading: String.raw`\b(?:enable javascript|initializing|just a moment|loading|please wait|prepar(?:ed|ing))\b`,
} as const;
export const emptyAppMountMarker = new RegExp(
	String.raw`<([a-z][\w:-]*)\b[^>]*\b${appMountIdMarker}[^>]*>\s*<\/\1\s*>`,
	"i",
);
export function reportedNotFoundError(
	markdown: string,
	title: string | undefined,
) {
	const titleText = title?.trim();
	if (
		/^(?:(?:article|page|post) not found|404)$/i.test(titleText ?? "") &&
		wordCount(markdown) < 80 &&
		(/(?:could not|couldn't|cannot|can't|unable to) (?:be found|find)\b/i.test(
			markdown,
		) ||
			/\b(?:page|document|url)\b[^\n]{0,80}\bdoes not exist\b/i.test(markdown))
	) {
		return "page reported not found";
	}
	const lines = contentLines(markdown, titleText, 4);
	return /^404:?\s*this page could not be found\.?$/i.test(lines[0] ?? "") &&
		/^this page could not be found\.?$/i.test(lines[1] ?? "")
		? "page reported not found"
		: undefined;
}

export function isRecoverableAppShell(
	html: string,
	document: Document,
): boolean {
	if (emptyAppMountMarker.test(html)) return true;
	try {
		const scriptCount = document.querySelectorAll(
			"script,link[rel~='modulepreload'],link[rel~='preload'][as='script']",
		).length;
		if (scriptCount === 0) return false;
		const mount = document.querySelector(appShellDom.mount);
		const primary =
			mount ?? document.querySelector(appShellDom.primary) ?? document.body;
		if (hasShellText(primary, 500)) return false;
		if (!mount && hasProse(primary)) return false;
		const meaningful = Array.from(
			primary?.querySelectorAll(appShellDom.meaningful) ?? [],
		).some((node) => hasShellText(node, 1));
		return !meaningful;
	} catch {
		return false;
	}
}

// A short page can be one plain paragraph beside a script. A paragraph that
// only asks the reader to wait or to turn JavaScript on is still a shell.
const waitingText = new RegExp(`${appShellDom.loading}|\\bjavascript\\b`, "i");
function hasProse(root: Element | null) {
	return Array.from(root?.querySelectorAll("p") ?? []).some((paragraph) => {
		const text = paragraph.textContent ?? "";
		return (
			wordCount(text) >= 20 &&
			!waitingText.test(text) &&
			!paragraph.closest("noscript,template,footer")
		);
	});
}

function hasShellText(root: Node | undefined | null, minLength: number) {
	if (!root) return false;
	let text = "";
	const stack: Node[] = [root];
	for (let node = stack.pop(); node; node = stack.pop()) {
		if (node.nodeType === 3) {
			text = (text + (node.textContent ?? "")).replace(/\s+/g, " ").trimStart();
			if (text.trimEnd().length >= minLength) return true;
		} else if (!/^(?:script|style|noscript)$/i.test(node.nodeName)) {
			for (let child = node.lastChild; child; child = child.previousSibling) {
				stack.push(child);
			}
		}
	}
	return false;
}

export function blockedAccessError(
	markdown: string,
	title: string | undefined,
	html = "",
) {
	return (
		clientChallengeError(markdown, title, html) ??
		(accessGate(markdown, title, html) ? "blocked by access gate" : undefined)
	);
}

export function isLanguageSelector(finalUrl: string, html: string) {
	return (
		/\/select-language(?:[/?#]|$)/i.test(finalUrl) &&
		/path-select-language|ecl-splash-page__language|currentPath":"select-language/i.test(
			html,
		)
	);
}

function clientChallengeError(
	markdown: string,
	title: string | undefined,
	html: string,
) {
	if (/client challenge/i.test(title ?? ""))
		return "blocked by client challenge";
	if (wordCount(markdown) > 160) return undefined;
	return /required part of this site couldn.t load/i.test(markdown) ||
		(/(?:\/|\b)anubis(?:\/|\b)/i.test(`${markdown}\n${html}`) &&
			/ensure the security of your connection/i.test(markdown)) ||
		isCloudflareChallenge(markdown, title, html)
		? "blocked by client challenge"
		: undefined;
}

function isCloudflareChallenge(
	markdown: string,
	title: string | undefined,
	html: string,
) {
	if (wordCount(markdown) > 80) return false;
	const text = whitespaceKey([title ?? "", markdown].join(" "));
	const marker =
		/cdn-cgi\/challenge-platform|cf-browser-verification|cf-challenge|_cf_chl_opt/i.test(
			html,
		);
	if (!marker && !/\bjust a moment\b/i.test(text)) return false;
	return /\bchecking if the site connection is secure\b|\benable javascript and cookies to continue\b|\bplease stand by\b/i.test(
		text,
	);
}

function accessGate(markdown: string, title: string | undefined, html: string) {
	const words = wordCount(markdown);
	if (words > 160 && !gateTitle(title)) return false;
	const compact = whitespaceKey([title ?? "", markdown].join(" "));
	const ambiguous = ambiguousGatePattern.test(compact);
	if (ambiguous && gateTitle(title)) return true;
	if (words > 160) return false;
	if (ambiguous && formLikeGate(html)) return true;
	if (
		/\b(?:complete the security check|paywall|verif(?:y|ying) (?:you are (?:a )?human|your identity))\b/i.test(
			compact,
		)
	)
		return true;
	if (ambiguous && standaloneGateCopy(markdown, title)) return true;
	return (
		words <= 60 &&
		gateTitle(title) &&
		(formLikeGate(html) || actionOnlyGate(markdown))
	);
}

function standaloneGateCopy(markdown: string, title: string | undefined) {
	const [only, second] = contentLines(markdown, title);
	return (
		only !== undefined &&
		second === undefined &&
		standaloneGatePattern.test(only)
	);
}

function contentLines(
	markdown: string,
	title: string | undefined,
	limit = Number.POSITIVE_INFINITY,
) {
	const lines = markdown
		.split(/\n+/)
		.map((line) => line.replace(/^#{1,6}\s*/, "").trim())
		.filter(Boolean)
		.slice(0, limit);
	if (lines[0]?.toLowerCase() === title?.trim().toLowerCase()) lines.shift();
	return lines;
}

const ambiguousGateSource =
	"(?:please log in(?: to continue)?|please sign in(?: to continue)?|sign in to continue|subscribe to continue)";
const ambiguousGatePattern = new RegExp(`\\b${ambiguousGateSource}\\b`, "i");
const standaloneGatePattern = new RegExp(`^${ambiguousGateSource}[.!]?$`, "i");

function gateTitle(title: string | undefined) {
	return /^(?:access denied|log in|login|sign in|subscribe|verify you are human)$/i.test(
		(title ?? "").trim(),
	);
}

function formLikeGate(html: string) {
	return /<form\b|type=["'](?:email|password)["']|name=["'](?:email|login|password|username)["']|(?:g-recaptcha|hcaptcha|cf-turnstile)/i.test(
		html,
	);
}

function actionOnlyGate(markdown: string) {
	return /\b(?:continue with (?:github|google|microsoft)|create account|email address|forgot password|password|remember me|sign in|log in)\b/i.test(
		markdown,
	);
}
