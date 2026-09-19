import type { FragmentSelection } from "../core/types.ts";
import { serializeRoot } from "./structured-fallback.ts";
import { shouldSkipElement } from "./structured-fallback-shared.ts";

const headingSelector = "h1,h2,h3,h4,h5,h6";

// Exact source boundaries only. An arbitrary element ID does not establish
// which surrounding prose belongs to it, so unsupported shapes fail closed.
export function extractFragment(
	document: Document,
	id: string,
	baseUrl: string,
) {
	const matches = Array.from(document.querySelectorAll("[id],a[name]")).filter(
		(element) => element.id === id || element.getAttribute("name") === id,
	);
	if (matches.length === 0) throw new Error(`Fragment not found: ${id}`);
	if (matches.length !== 1) throw new Error(`Ambiguous fragment: ${id}`);
	const target = matches[0]!;
	for (
		let parent: Element | null = target;
		parent;
		parent = parent.parentElement
	)
		if (shouldSkipElement(parent))
			throw new Error(`Fragment is hidden or excluded: ${id}`);
	if (target.closest("table"))
		throw new Error(`Unsupported fragment boundary inside a table: ${id}`);
	const boundary = fragmentBoundary(target, id);
	for (
		let parent: Element | null = boundary.start;
		parent;
		parent = parent.parentElement
	)
		if (shouldSkipElement(parent))
			throw new Error(`Fragment is hidden or excluded: ${id}`);
	const context = fragmentContext(document, boundary.start);
	const root = document.createElement("div");
	// Keep the exact requested source identity even when the serializer would
	// otherwise discard a list item's or section container's ID.
	const anchor = document.createElement("a");
	anchor.id = id;
	const wrapper = document.createElement(boundary.wrapper);
	for (const node of boundary.nodes) wrapper.appendChild(node.cloneNode(true));
	// The definition/list renderers expect the caller to remove hidden nodes.
	// Scrub the projection, while keeping the complete original for provenance.
	for (const element of wrapper.querySelectorAll("*"))
		if (shouldSkipElement(element)) element.remove();
	if (
		boundary.kind === "definition" &&
		!Array.from(wrapper.children).some(
			(element) =>
				element.tagName === "DD" &&
				serializeRoot(element, baseUrl, true).markdown.trim(),
		)
	)
		throw new Error(`Empty fragment body: ${id}`);
	root.appendChild(wrapper);
	const result = serializeRoot(root, baseUrl, true);
	if (result.truncated)
		throw new Error(`Fragment exceeds extraction limits: ${id}`);
	const body = result.markdown.replace(/<a\s[^>]*><\/a>/g, "").trim();
	if (
		!body ||
		(boundary.kind === "heading" &&
			!body.split("\n").some((line) => line.trim() && !/^#{1,6}\s/.test(line)))
	)
		throw new Error(`Empty fragment body: ${id}`);
	root.insertBefore(anchor, wrapper);
	const selection: FragmentSelection = {
		fragment: id,
		kind: boundary.kind,
		context,
		scope: "source-fragment",
	};
	return {
		...result,
		markdown: `${anchor.outerHTML}\n\n${result.markdown}`,
		selection,
	};
}

function fragmentBoundary(target: Element, id: string) {
	let start = target;
	if (/^(?:A|SPAN)$/.test(target.tagName) && !target.textContent?.trim()) {
		const next = target.nextElementSibling;
		if (next?.matches(`${headingSelector},li,dt,section,article`)) start = next;
	}
	const term = start.closest("dt");
	if (term) {
		const nodes: Element[] = [term];
		for (
			let next = term.nextElementSibling;
			next?.tagName === "DD";
			next = next.nextElementSibling
		)
			nodes.push(next);
		if (nodes.length < 2)
			throw new Error(`Fragment has no definition body: ${id}`);
		return { start: term, nodes, wrapper: "dl", kind: "definition" as const };
	}
	if (start.tagName === "LI")
		return { start, nodes: [start], wrapper: "ul", kind: "list-item" as const };
	if (start.matches("section,article"))
		return { start, nodes: [start], wrapper: "div", kind: "section" as const };
	const heading = start.closest(headingSelector);
	if (heading) {
		if (
			!heading.parentElement?.matches("main,article,section,body,[role=main]")
		)
			throw new Error(`Unsupported heading container: ${id}`);
		const level = Number(heading.tagName[1]);
		const nodes: Node[] = [heading];
		for (let next = heading.nextSibling; next; next = next.nextSibling) {
			if (next.nodeType === 1) {
				const element = next as Element;
				if (
					element.matches(headingSelector) &&
					Number(element.tagName[1]) <= level
				)
					break;
				// A wrapped peer heading has an unclear sibling boundary.
				if (
					Array.from(element.querySelectorAll(headingSelector)).some(
						(h) => Number(h.tagName[1]) <= level,
					)
				)
					throw new Error(`Unsupported wrapped heading boundary: ${id}`);
			}
			nodes.push(next);
		}
		if (!nodes.slice(1).some((node) => node.textContent?.trim()))
			throw new Error(`Fragment heading has no sibling body: ${id}`);
		return { start: heading, nodes, wrapper: "div", kind: "heading" as const };
	}
	throw new Error(
		`Unsupported fragment boundary (${target.tagName.toLowerCase()}): ${id}`,
	);
}

function fragmentContext(document: Document, target: Element) {
	const headings: Array<{ level: number; text: string }> = [];
	for (const element of document.querySelectorAll(
		`${headingSelector},dt,li,section,article`,
	)) {
		if (element === target) break;
		if (!element.matches(headingSelector)) continue;
		let excluded = false;
		for (let p: Element | null = element; p; p = p.parentElement)
			if (shouldSkipElement(p)) {
				excluded = true;
				break;
			}
		if (excluded) continue;
		const level = Number(element.tagName[1]);
		while (headings.length && headings[headings.length - 1]!.level >= level)
			headings.pop();
		headings.push({ level, text: element.textContent?.trim() ?? "" });
	}
	const terms: string[] = [];
	for (let p = target.parentElement; p; p = p.parentElement) {
		if (p.tagName !== "DD") continue;
		let previous = p.previousElementSibling;
		while (previous?.tagName === "DD")
			previous = previous.previousElementSibling;
		if (previous?.tagName === "DT")
			terms.unshift(previous.textContent?.trim() ?? "");
	}
	return [...headings.map((heading) => heading.text), ...terms];
}
