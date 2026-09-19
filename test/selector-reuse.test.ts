import { expect, test } from "bun:test";
import { DOMParser, parseHTML } from "linkedom";

test("parsed selector arrays keep their original compilation path", () => {
	const { document } = parseHTML(
		"<html><body><p>P</p><span>S</span></body></html>",
	);
	// LinkeDOM also forwards css-what tokens at runtime, outside the DOM types.
	const token = (name: string) =>
		[[{ type: "tag", name, namespace: null }]] as unknown as string;
	expect(
		[...document.querySelectorAll(token("p"))].map((node) => node.localName),
	).toEqual(["p"]);
	expect(
		[...document.querySelectorAll(token("span"))].map((node) => node.localName),
	).toEqual(["span"]);
});

test("selector reuse observes mutations, detachment, and reparenting", () => {
	const { document } = parseHTML(
		'<html><body><main class="active"><p data-key="yes">A</p></main><aside><p>B</p></aside></body></html>',
	);
	const main = document.querySelector("main")!;
	const aside = document.querySelector("aside")!;
	const first = main.firstElementChild!;
	const select = () => document.querySelectorAll(".active > p[data-key=yes]");
	expect([...select()]).toEqual([first]);
	first.setAttribute("data-key", "no");
	expect(select().length).toBe(0);
	first.setAttribute("data-key", "yes");
	expect([...select()]).toEqual([first]);
	aside.append(first);
	expect(select().length).toBe(0);
	aside.className = "active";
	expect([...select()]).toEqual([first]);
	first.remove();
	expect(select().length).toBe(0);
	expect(first.matches("p[data-key=yes]")).toBe(true);
	main.append(first);
	expect([...select()]).toEqual([first]);
	for (let index = 0; index < 300; index++) {
		document.querySelectorAll(`[data-eviction="${index}"]`);
	}
	expect([...select()]).toEqual([first]);
});

test("scoped and relational selectors retain fresh query state", () => {
	const { document } = parseHTML(
		'<html><body><section id="a"><p class="flag"></p></section><section id="b"><p></p></section></body></html>',
	);
	const a = document.querySelector("#a")!;
	const b = document.querySelector("#b")!;
	expect(a.querySelector(":scope > p")).toBe(a.firstElementChild);
	expect(b.querySelector(":scope > p")).toBe(b.firstElementChild);
	expect(document.querySelector("section:has(> .flag)")).toBe(a);
	a.firstElementChild!.className = "";
	b.firstElementChild!.className = "flag";
	expect(document.querySelector("section:has(> .flag)")).toBe(b);
	expect(a.matches("section:has(> .flag)")).toBe(false);
	expect(b.matches("section:has(> .flag)")).toBe(true);
});

test("selector reuse preserves XML case matching", () => {
	const document = new DOMParser().parseFromString(
		'<Root><Thing id="upper"/><thing id="lower"/></Root>',
		"text/xml",
	);
	for (let index = 0; index < 2; index++) {
		expect(document.querySelector("Thing")?.getAttribute("id")).toBe("upper");
		expect(document.querySelector("thing")?.getAttribute("id")).toBe("lower");
	}
});
