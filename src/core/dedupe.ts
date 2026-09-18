import { maxGeneratedCapturePages } from "./config.ts";
import { identityKeys, identityUrls } from "./identity.ts";
import { wordCount } from "./text.ts";
import {
	discoverySourceScore,
	type PageRecord,
	type PageSuccess,
} from "./types.ts";

export function createRecordIndex() {
	const records = new Map<number, PageRecord>();
	const byKey = new Map<string, number>();
	let next = 0;
	let size = 0;
	return {
		get size() {
			return size;
		},
		add(record: PageRecord) {
			if (!record.ok) {
				records.set(next++, record);
				return;
			}
			const matches = [
				...new Set(
					identityKeys(record).flatMap((key) => {
						const slot = byKey.get(key);
						return slot === undefined ? [] : [slot];
					}),
				),
			].sort((a, b) => a - b);
			const slot = matches[0] ?? next++;
			const existing = matches.map((key) => records.get(key) as PageSuccess);
			const candidates = [...existing, record];
			const survivor = candidates.reduce(betterRecord);
			for (const duplicate of candidates) {
				if (duplicate !== survivor) mergeRecord(survivor, duplicate);
			}
			for (const key of matches) if (key !== slot) records.delete(key);
			records.set(slot, survivor);
			for (const key of identityKeys(survivor)) byKey.set(key, slot);
			size += 1 - matches.length;
		},
		values() {
			return [...records.values()].filter(
				(record) =>
					record.ok ||
					record.failureKind !== "empty" ||
					!identityKeys(record).some((key) => byKey.has(key)),
			);
		},
	};
}

function mergeRecord(target: PageSuccess, duplicate: PageSuccess) {
	if (duplicate.linksTruncated) target.linksTruncated = true;
	const aliases = new Set(target.aliases ?? []);
	const primary = new Set(identityUrls(target));
	for (const value of identityUrls(duplicate)) {
		if (value && !primary.has(value)) aliases.add(value);
	}
	if (aliases.size) target.aliases = [...aliases].sort();
	else delete target.aliases;
	const mergedLinks = [...new Set([...target.links, ...duplicate.links])];
	if (mergedLinks.length > maxGeneratedCapturePages)
		target.linksTruncated = true;
	target.links = mergedLinks.slice(0, maxGeneratedCapturePages).sort();
}

function betterRecord(a: PageSuccess, b: PageSuccess) {
	if (a.wasSeed !== b.wasSeed) return a.wasSeed ? a : b;
	return recordScore(b) > recordScore(a) ? b : a;
}

function recordScore(record: PageSuccess) {
	return (
		extractorScore(record.extractor) * 10_000 +
		discoverySourceScore(record.source) * 1_000 +
		(record.wasSeed ? 500 : 0) +
		Math.min(wordCount(record.markdown), 2_000) / 100
	);
}

function extractorScore(extractor: PageSuccess["extractor"]): number {
	switch (extractor) {
		case "markdown":
			return 4;
		case "text":
			return 3;
		case "html":
		case "structured":
			return 2;
		case "fallback":
			return 1;
	}
}
