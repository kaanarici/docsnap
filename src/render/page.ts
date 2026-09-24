import { z } from "zod";
import { appShellDom } from "../extract/app-shell.ts";
import { srcsetCandidates } from "../extract/structured-fallback-shared.ts";

const maxRenderedDomNodes = 100_000;
// Auto-scroll moves one viewport per step and pauses long enough for
// IntersectionObserver callbacks and lazy image requests to start.
const scrollStepMs = 60;
// At the bottom, load-on-scroll content gets this long to arrive.
const scrollBottomMs = 400;

// Where DocSnap's isolated world attaches what the page's own scripts cannot
// reach: a cross-origin frame's parsed HTML on its <iframe>, and a closed
// shadow root on its host. Only that world sees these properties.
const frameKey = `Symbol.for("docsnap.frame")`;
const shadowKey = `Symbol.for("docsnap.shadowRoot")`;

export const blockerSource = `(() => {
	const blocked = name => class { constructor() { throw new DOMException(name + " disabled", "SecurityError"); } };
	for (const name of ["WebSocket", "EventSource", "WebTransport", "SharedWorker", "RTCPeerConnection", "webkitRTCPeerConnection"]) Object.defineProperty(globalThis, name, { value: blocked(name), configurable: false, writable: false });
	if (globalThis.navigator && "sendBeacon" in navigator) Object.defineProperty(navigator, "sendBeacon", { value: () => false, configurable: false, writable: false });
	try { if (globalThis.Navigator) delete Navigator.prototype.serviceWorker; } catch {}
})();`;

// The last field counts custom elements without an open shadow root: the
// hosts a closed root could hide behind.
export const shellStateExpression = `(() => {
	const roots = [document];
	let pendingFrames = 0, embeddedFingerprint = "", closedHosts = 0;
	for (let index = 0; index < roots.length; index++) for (const element of roots[index].querySelectorAll("*")) {
		if (element.shadowRoot) roots.push(element.shadowRoot);
		else if (element.localName.includes("-")) closedHosts++;
		try { if (element.tagName === "IFRAME") {
			const frame = element.contentDocument, src = element.getAttribute("src");
			if (src && new URL(src, element.baseURI).origin === location.origin) {
				if (!frame || frame.readyState === "loading" || frame.URL === "about:blank" && !frame.body?.childElementCount) pendingFrames++;
				else embeddedFingerprint += frame.URL + ":" + (frame.body?.textContent ?? "").length;
			}
			if (frame) roots.push(frame);
		} } catch {}
	}
	const primary = roots.map(root => root.querySelector(${JSON.stringify(appShellDom.mount)}) ?? root.querySelector(${JSON.stringify(appShellDom.primary)}) ?? root.body ?? root.host).filter(Boolean).sort((a, b) => (b.textContent ?? "").length - (a.textContent ?? "").length)[0];
	const text = (typeof primary?.innerText === "string" ? primary.innerText : primary?.textContent ?? "").replace(/\\s+/g, " ").trim();
	const meaningful = (primary?.matches(${JSON.stringify(appShellDom.meaningful)}) && text ? 1 : 0) + Array.from(primary?.querySelectorAll(${JSON.stringify(appShellDom.meaningful)}) ?? []).filter(node => (node.textContent ?? "").trim()).length;
	const loadingHits = text.slice(0, 180).match(new RegExp(${JSON.stringify(appShellDom.loading)}, "gi"))?.length ?? 0;
	let fingerprint = 2166136261;
	for (const char of text + embeddedFingerprint + Array.from(primary?.querySelectorAll("a[href],img[src],source[src],source[srcset],video[src],audio[src]") ?? [], node => [node.tagName, node.getAttribute("href"), node.getAttribute("src"), node.getAttribute("srcset")].join(":")).join("|")) fingerprint = Math.imul(fingerprint ^ char.charCodeAt(0), 16777619);
	// A page with hundreds of characters of text is not a loading placeholder,
	// even when it is about loading.
	return [document.readyState !== "loading", text.length, meaningful, loadingHits > 0 && (text.length < 180 || loadingHits > 1 && text.length < 500), fingerprint >>> 0, pendingFrames, closedHosts];
})()`;
export const shellStateSchema = z
	.tuple([
		z.boolean(),
		z.number(),
		z.number(),
		z.boolean(),
		z.number(),
		z.number(),
		z.number(),
	])
	.transform(
		([
			ready,
			textLength,
			meaningful,
			loading,
			fingerprint,
			pendingFrames,
			closedHosts,
		]) => ({
			ready,
			textLength,
			meaningful,
			loading,
			fingerprint,
			pendingFrames,
			closedHosts,
		}),
	);

// Scrolls the page (or, in app layouts, its largest scrolling pane) one
// viewport at a time, so lazy images and load-on-scroll content arrive, and
// stops at the bottom once the page stops growing, or at the time budget.
// Returns to the top and reports [steps, starting height, final height,
// whether the bottom was reached].
export const autoScrollExpression = (budgetMs: number) => `(async () => {
	const started = performance.now();
	const page = document.scrollingElement ?? document.documentElement;
	const scrolls = element => element.scrollHeight - element.clientHeight > 64;
	let scroller = page;
	if (!scrolls(page)) for (const element of document.body?.querySelectorAll("*") ?? []) {
		if (element.clientHeight >= innerHeight / 2 && scrolls(element) && (scroller === page || element.scrollHeight > scroller.scrollHeight) && /^(auto|scroll|overlay)$/.test(getComputedStyle(element).overflowY)) scroller = element;
	}
	const initial = scroller.scrollHeight;
	if (!scrolls(scroller)) return [0, initial, initial, true];
	let steps = 0, height = initial, still = 0;
	while (still < ${scrollBottomMs} && performance.now() - started < ${budgetMs}) {
		scroller.scrollTo({ top: scroller.scrollTop + scroller.clientHeight, behavior: "instant" });
		steps++;
		await new Promise(resolve => setTimeout(resolve, ${scrollStepMs}));
		const grew = scroller.scrollHeight > height;
		height = scroller.scrollHeight;
		still = !grew && scroller.scrollTop + scroller.clientHeight >= height - 1 ? still + ${scrollStepMs} : 0;
	}
	scroller.scrollTo({ top: 0, behavior: "instant" });
	return [steps, initial, height, still >= ${scrollBottomMs}];
})()`;
export const autoScrollSchema = z
	.tuple([z.number(), z.number(), z.number(), z.boolean()])
	.transform(([steps, startHeight, endHeight, bottom]) => ({
		steps,
		startHeight,
		endHeight,
		bottom,
	}));

// Before a screenshot or PDF: fonts ready and loaded images decoded, within
// the budget, and finite animations (the fade-ins that scrolling started)
// skipped to their end. Reports [images, loaded images].
export const visualReadyExpression = (budgetMs: number) => `(async () => {
	const deadline = new Promise(resolve => setTimeout(resolve, ${budgetMs}));
	const images = Array.from(document.images);
	const loaded = images.filter(image => image.complete && image.naturalWidth > 0);
	await Promise.race([Promise.allSettled([document.fonts?.ready, ...loaded.map(image => image.decode())]), deadline]);
	for (const animation of document.getAnimations?.() ?? []) {
		try { if (animation.playState === "running" && Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish(); } catch {}
	}
	await Promise.race([new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))), deadline]);
	return [images.length, loaded.length];
})()`;
export const visualReadySchema = z
	.tuple([z.number(), z.number()])
	.transform(([total, loaded]) => ({ total, loaded }));

// Called on an <iframe>: whether it shows anything. Hidden and one-pixel
// frames are trackers, not content.
const frameShown = `box => box.width > 1 && box.height > 1`;
export const frameShownSource = `function () { return (${frameShown})(this.getBoundingClientRect()); }`;

// Called on an <iframe> in DocSnap's isolated world with the frame's
// serialized HTML. DOMParser documents are inert: nothing in them runs or
// loads.
export const attachFrameSource = `function (html) { this[${frameKey}] = new DOMParser().parseFromString(html, "text/html"); }`;

// Called on a closed shadow root's host with the root.
export const attachShadowSource = `function (root) { this[${shadowKey}] = root; }`;

// The page's HTML, its URLs made absolute and each shadow root and readable
// frame copied in as a section. Reports [HTML, URL, bytes, the budget it
// went past]; the HTML is empty past maxBytes.
export const renderedPageExpression = (maxBytes: number) => `(() => {
	const parseSrcset = ${srcsetCandidates.toString()};
	const primarySelector = ${JSON.stringify(`${appShellDom.mount},${appShellDom.primary}`)};
	const shadowRootOf = node => node.shadowRoot ?? node[${shadowKey}];
	const frameDocument = node => { try { return node.contentDocument ?? node[${frameKey}]; } catch { return node[${frameKey}]; } };
	const roots = [document.documentElement];
	const nodeLimit = Math.min(${maxRenderedDomNodes}, Math.max(1000, Math.floor(${maxBytes} / 64)));
	let nodes = 0, estimatedBytes = 0;
	const exceeded = reason => ["", location.href, ${maxBytes + 1}, reason];
	const absoluteUrl = (value, base) => { try { return new URL(value, base).href; } catch { return value; } };
	const rewrittenAttribute = (name, value, base) => name === "srcset"
		? parseSrcset(value).map(candidate => [absoluteUrl(candidate.url, base), candidate.descriptor].filter(Boolean).join(" ")).join(", ")
		: name === "href" || name === "src" || name === "poster" ? absoluteUrl(value, base) : value;
	const frameLink = frame => {
		const link = document.createElement("a");
		link.href = frame.src;
		link.textContent = frame.title ? "Embedded frame: " + frame.title : "Embedded frame";
		return link;
	};
	const add = (value, overhead = 0, quoted = false) => {
		estimatedBytes += overhead;
		for (let index = 0; index < value.length && estimatedBytes <= ${maxBytes}; index++) {
			const code = value.charCodeAt(index);
			if (code < 0x80) estimatedBytes++;
			else if (code < 0x800) estimatedBytes += 2;
			else if (code >= 0xD800 && code <= 0xDBFF && value.charCodeAt(index + 1) >= 0xDC00 && value.charCodeAt(index + 1) <= 0xDFFF) { estimatedBytes += 4; index++; }
			else estimatedBytes += 3;
			if (value[index] === "&") estimatedBytes += 4;
			else if (value[index] === "<" || value[index] === ">") estimatedBytes += 3;
			else if (quoted && value[index] === '"') estimatedBytes += 5;
		}
		return estimatedBytes <= ${maxBytes};
	};
	for (let rootIndex = 0; rootIndex < roots.length; rootIndex++) {
		const root = roots[rootIndex];
		if (!root) continue;
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_COMMENT);
		for (let node = root; node; node = walker.nextNode()) {
			if (++nodes > nodeLimit) return exceeded("DOM node budget");
			if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.COMMENT_NODE) {
				if (!add(node.nodeValue ?? "", node.nodeType === Node.COMMENT_NODE ? 7 : 0)) return exceeded("DOM byte budget");
				continue;
			}
			if (node.nodeType !== Node.ELEMENT_NODE) continue;
			if (!add(node.tagName, 5) || !add(node.tagName, 3)) return exceeded("DOM byte budget");
			for (const attribute of node.attributes) {
				if (!add(attribute.name, 4)) return exceeded("DOM byte budget");
				if (!add(rewrittenAttribute(attribute.name, attribute.value, node.baseURI), 0, true)) return exceeded("DOM byte budget");
			}
			const shadow = shadowRootOf(node);
			if (shadow) {
				roots.push(shadow);
				if (!add("shadow", 48, true)) return exceeded("DOM byte budget");
			}
			if (node.tagName === "TEMPLATE") roots.push(node.content);
			if (node.tagName === "IFRAME") {
				const frame = frameDocument(node)?.documentElement;
				if (frame) roots.push(frame);
				if (!add(absoluteUrl(node.getAttribute("src") ?? "", node.baseURI), 96, true)) return exceeded("DOM byte budget");
			}
		}
	}
	const copyRoots = (sourceRoot, targetRoot) => {
		const sources = Array.from(sourceRoot.querySelectorAll("*"));
		const targets = Array.from(targetRoot.querySelectorAll("*")).slice(0, sources.length);
		for (let index = 0; index < sources.length; index++) {
			const source = sources[index], target = targets[index];
			if (!target) continue;
			for (const name of ["href", "src", "poster", "srcset"]) if (source.hasAttribute(name)) target.setAttribute(name, rewrittenAttribute(name, source.getAttribute(name), source.baseURI));
			let embedded = shadowRootOf(source), kind = "shadow";
			if (!embedded && source.tagName === "IFRAME") { embedded = frameDocument(source)?.body; kind = "frame"; }
			if (!embedded) {
				// A frame DocSnap could not read still names its source.
				if (source.tagName === "IFRAME" && /^https?:/i.test(source.src) && (${frameShown})(source.getBoundingClientRect())) target.replaceWith(frameLink(source));
				continue;
			}
			const section = document.createElement("section");
			section.setAttribute("data-docsnap-root", kind);
			section.append(...Array.from(embedded.childNodes, node => node.cloneNode(true)));
			copyRoots(embedded, section);
			if (kind === "frame") {
				section.prepend(frameLink(source));
				const primary = target.closest(primarySelector) ?? targetRoot.querySelector(primarySelector);
				if (primary && !primary.contains(target)) { target.remove(); primary.append(section); }
				else target.replaceWith(section);
			} else target.append(section);
		}
	};
	const root = document.documentElement?.cloneNode(true);
	if (!root) return ["", location.href, 0, ""];
	copyRoots(document.documentElement, root);
	const html = root.outerHTML, bytes = new TextEncoder().encode(html).byteLength;
	return [bytes <= ${maxBytes} ? html : "", location.href, bytes, ""];
})()`;
export const renderedPageSchema = z
	.tuple([z.string(), z.string(), z.number(), z.string()])
	.transform(([html, url, bytes, exceeded]) => ({
		html,
		url,
		bytes,
		exceeded,
	}));
