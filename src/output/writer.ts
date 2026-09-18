import { randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	readdir,
	realpath,
	rename,
	rm,
	rmdir,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
	acquireDirLock,
	type DirLock,
	releaseDirLock,
} from "../core/dir-lock.ts";
import {
	assertInsideRoot,
	assertRealPathInside,
	assertSafeRoot,
	assertTrustedMutationPath,
	isInsideOrSame,
	realPathIsInside,
	resolveSafeRelativePath,
} from "../core/fs-safety.ts";
import { InputError } from "../core/input-error.ts";
import { runBounded } from "../core/parallel.ts";
import type {
	PageOutput,
	PipelineConfig,
	RedirectHop,
	RefreshSummary,
	RunRecord,
	RunSummary,
} from "../core/types.ts";
import { validatePublicHttpUrl } from "../security/url.ts";
import { refreshSummary } from "./changes.ts";
import { runFiles } from "./files.ts";
import { loadPrior, type PriorState, readPriorOutput } from "./prior.ts";
import { type CorpusSnapshot, corpusLimits } from "./read.ts";
import {
	commitMoves,
	type Move,
	recoverOutput,
	transactionPath,
} from "./transaction.ts";

export type StagedPages = {
	outputs: PageOutput[];
	skippedWrites: number;
	refresh: RefreshSummary;
	unchanged: CorpusSnapshot[];
	writes: StagedWrite[];
	cleanStage?: string;
	outDir: string;
};

type StagedWrite = { target: string; temp?: string };

export async function prepareOutput(config: PipelineConfig): Promise<void> {
	assertOutputRootSafe(config);
	const outDir = resolve(config.outDir);
	try {
		if (!(await lstat(outDir)).isDirectory()) {
			throw new InputError(
				`Output path is not a directory: ${config.outDir}`,
				"Choose a directory path with --out.",
			);
		}
	} catch (error) {
		if (!isNotFound(error)) throw error;
	}
	await assertSafeOutputRoot(outDir, config.outDir);
	if (config.clean) await assertSafeCleanDir(outDir, config);
	const mutationError = `Refusing externally writable output path: ${config.outDir}`;
	try {
		await assertTrustedMutationPath(outDir, mutationError);
		await mkdir(outDir, { recursive: true, mode: 0o700 });
		await assertSafeOutputRoot(outDir, config.outDir);
		await assertTrustedMutationPath(outDir, mutationError);
	} catch (error) {
		throw asOutputTrustError(error, mutationError);
	}
}

function asOutputTrustError(error: unknown, mutationError: string) {
	if (!(error instanceof Error) || !error.message.startsWith(mutationError)) {
		return error;
	}
	return new InputError(
		error.message,
		"Remove group and world write access from the directory the error names, or pass --out with a directory you own, such as one under your home directory.",
	);
}

export async function outputDirHasContent(outputDir: string): Promise<boolean> {
	const resolvedOutputDir = resolve(outputDir);
	await assertSafeOutputRoot(resolvedOutputDir, outputDir);
	try {
		const entries = await readdir(resolvedOutputDir);
		return entries.some((entry) => entry !== ".DS_Store");
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
}

export function assertOutputRootSafe(config: PipelineConfig): void {
	assertSafeRoot(
		resolve(config.outDir),
		`Refusing to use unsafe output directory: ${config.outDir}`,
	);
}

export async function acquireOutputLock(
	config: Pick<PipelineConfig, "outDir">,
): Promise<DirLock | undefined> {
	const outDir = resolve(config.outDir);
	return acquireDirLock({
		path: join(dirname(outDir), `.${basename(outDir)}.docsnap-lock`),
		waitTimeoutMs: 30_000,
		timeoutMessage: () =>
			`Another docsnap run is writing to ${config.outDir}. Wait for it to finish or choose a different --out.`,
	});
}

export const releaseOutputLock = releaseDirLock;

export async function stagePages(
	outputs: PageOutput[],
	config: PipelineConfig,
	prior?: PriorState,
): Promise<StagedPages> {
	assertPageOutputs(outputs, config);
	const cleanStage = config.clean ? await createCleanStage(config) : undefined;
	const writes: StagedWrite[] = [];
	const unchanged = new Set<string>();
	const snapshots = prior?.outputs ?? new Map<string, CorpusSnapshot>();
	try {
		const stagedWrites = await runBounded(
			outputs,
			{ concurrency: 4, perOrigin: 4, key: () => "" },
			async (output) => {
				const existing = config.clean
					? undefined
					: await readPriorOutput(config, output.outputPath, snapshots);
				const wrote = existing !== output.rendered;
				if (!wrote) unchanged.add(output.outputPath);
				if (cleanStage) {
					await atomicWrite(
						join(cleanStage, output.outputPath),
						output.rendered,
						cleanStage,
					);
				} else if (wrote) {
					const write = await stageAtomicWrite(
						join(config.outDir, output.outputPath),
						output.rendered,
						config.outDir,
					);
					writes.push(write);
					return write;
				}
				return undefined;
			},
		);
		const staged: StagedPages = {
			outputs,
			skippedWrites: unchanged.size,
			refresh: refreshSummary(prior, outputs, unchanged),
			unchanged: [...unchanged].map((path) => snapshots.get(path)!),
			writes: stagedWrites.filter((write) => write !== undefined),
			outDir: config.outDir,
		};
		if (cleanStage) staged.cleanStage = cleanStage;
		return staged;
	} catch (error) {
		await cleanupStagedWrites(writes);
		if (cleanStage) await rm(cleanStage, { recursive: true, force: true });
		throw error;
	}
}

export async function commitStagedOutput(
	staged: StagedPages,
	records: RunRecord[],
	summary: RunSummary,
	config: PipelineConfig,
): Promise<void> {
	if (resolve(staged.outDir) !== resolve(config.outDir)) {
		throw new Error("Staged output directory changed before commit");
	}
	await runBounded(
		staged.unchanged,
		{ concurrency: 4, perOrigin: 4, key: () => "" },
		async (snapshot) => {
			if (!(await snapshot.isCurrent()))
				throw new Error("Corpus changed before commit; retry the capture.");
		},
	);
	const manifest = boundedRunFile(
		runFiles.manifest,
		`${records.map((record) => JSON.stringify(manifestRecord(record))).join("\n")}\n`,
		corpusLimits.manifestBytes,
	);
	const summaryBody = boundedRunFile(
		runFiles.summary,
		`${JSON.stringify(summary, null, 2)}\n`,
		corpusLimits.summaryBytes,
	);
	if (staged.cleanStage) {
		await commitCleanOutput(staged.cleanStage, manifest, summaryBody, config);
		delete staged.cleanStage;
		return;
	}
	for (const [file, body] of [
		[runFiles.manifest, manifest],
		[runFiles.summary, summaryBody],
	] as const) {
		staged.writes.push(
			await stageAtomicWrite(join(config.outDir, file), body, config.outDir),
		);
	}
	await commitWrites(staged.writes, config.outDir);
	staged.writes.length = 0;
}

export async function discardStagedOutput(staged: StagedPages): Promise<void> {
	await cleanupStagedWrites(staged.writes);
	if (staged.cleanStage)
		await rm(staged.cleanStage, { recursive: true, force: true });
}

export async function stageStalePages(
	staged: StagedPages,
	prior: PriorState,
	config: PipelineConfig,
): Promise<void> {
	if (config.clean || !prior.enabled) return;
	const currentPaths = new Set(
		staged.outputs.map((record) => record.outputPath),
	);
	const stale = prior.records
		.map((record) => record.outputPath)
		.filter((path) => !currentPaths.has(path));
	if (stale.length === 0) return;
	const realOutputDir = await realpath(config.outDir);
	const removals = await runBounded(
		stale,
		{ concurrency: 64, perOrigin: 64, key: () => "" },
		(path) => stagedRemoval(realOutputDir, path, config),
	);
	staged.writes.push(
		...removals.filter((write): write is StagedWrite => Boolean(write)),
	);
}

function boundedRunFile(file: string, body: string, maxBytes: number) {
	if (Buffer.byteLength(body) > maxBytes)
		throw new Error(`${file} exceeds the supported size`);
	return body;
}

function manifestRecord(record: RunRecord) {
	if (record.ok) {
		const { markdown: _markdown, rendered: _rendered, ...fields } = record;
		return orderManifestFields(compactManifestFields(fields));
	}
	const { markdown: _markdown, ...fields } = record;
	return orderManifestFields(compactManifestFields(fields));
}

const manifestKeyOrder = [
	"ok",
	"url",
	"finalUrl",
	"sourceUrl",
	"status",
	"source",
	"wasSeed",
	"kind",
	"adapter",
	"extractor",
	"extractorVersion",
	"title",
	"canonicalUrl",
	"aliases",
	"sourceHash",
	"contentHash",
	"outputHash",
	"outputPath",
	"fetchedAt",
	"etag",
	"lastModified",
	"byteSource",
	"qualityReasons",
	"linksTruncated",
	"redirects",
	"sections",
	"links",
	"error",
	"failureKind",
];

// Records reused from a prior manifest and records built fresh carry the
// same fields in different property order; a fixed order keeps reruns
// byte-stable.
function orderManifestFields(record: Record<string, unknown>) {
	const ordered: Record<string, unknown> = {};
	for (const key of manifestKeyOrder) {
		if (record[key] !== undefined) ordered[key] = record[key];
	}
	for (const key of Object.keys(record).sort()) {
		if (!(key in ordered) && record[key] !== undefined) {
			ordered[key] = record[key];
		}
	}
	return ordered;
}

type ManifestCollections = {
	links: string[];
	aliases?: string[];
	redirects: RedirectHop[];
	qualityReasons: string[];
};

// The bounded public link set makes manifest.jsonl usable as a corpus graph;
// linksTruncated records when the source exceeded that bound.
function compactManifestFields<T extends ManifestCollections>(record: T) {
	const { links, aliases = [], redirects, qualityReasons, ...fields } = record;
	return {
		...fields,
		links: publicManifestUrls(links),
		aliases: aliases.length ? aliases : undefined,
		redirects: redirects.length ? redirects : undefined,
		qualityReasons: qualityReasons.length ? qualityReasons : undefined,
	};
}

function publicManifestUrls(values: readonly string[]) {
	return values.filter((value) => !validatePublicHttpUrl(value));
}

async function stagedRemoval(
	realOutputDir: string,
	outputPath: string,
	config: PipelineConfig,
): Promise<StagedWrite | undefined> {
	const target = resolveSafeRelativePath(config.outDir, outputPath);
	if (!target) return;
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(target);
	} catch (error) {
		if (isNotFound(error)) return;
		throw error;
	}
	const realParent = await realpath(dirname(target));
	if (!isInsideOrSame(realOutputDir, realParent)) {
		throw new Error(
			`Refusing to remove stale page outside output directory: ${outputPath}`,
		);
	}
	if (!info.isFile() && !info.isSymbolicLink()) {
		throw new Error(`Refusing to remove non-file stale output: ${outputPath}`);
	}
	return { target };
}

async function atomicWrite(
	path: string,
	body: string | Uint8Array,
	root: string,
) {
	const staged = await stageAtomicWrite(path, body, root);
	try {
		await assertSafeParent(dirname(staged.target), resolve(root), path);
		await rename(staged.temp, staged.target);
	} finally {
		await rm(staged.temp, { force: true });
	}
}

async function stageAtomicWrite(
	path: string,
	body: string | Uint8Array,
	root: string,
): Promise<StagedWrite & { temp: string }> {
	const target = resolve(path);
	const resolvedRoot = resolve(root);
	assertInsideRoot(
		resolvedRoot,
		target,
		`Refusing to write outside output directory: ${path}`,
	);
	await assertSafeParent(dirname(target), resolvedRoot, path);
	await mkdir(dirname(target), { recursive: true, mode: 0o700 });
	const [realRoot, realParent] = await Promise.all([
		realpath(resolvedRoot),
		realpath(dirname(target)),
	]);
	if (!isInsideOrSame(realRoot, realParent)) {
		throw new Error(`Refusing to write outside output directory: ${path}`);
	}
	const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, body, { flag: "wx", mode: 0o600 });
		await assertSafeParent(dirname(target), resolvedRoot, path);
		return { target, temp };
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}

function assertPageOutputs(outputs: PageOutput[], config: PipelineConfig) {
	const paths = new Set<string>();
	for (const output of outputs) {
		if (!resolveSafeRelativePath(config.outDir, output.outputPath)) {
			throw new Error(
				`Refusing to write unsafe page path: ${output.outputPath}`,
			);
		}
		if (paths.has(output.outputPath)) {
			throw new Error(
				`Refusing to write duplicate page path: ${output.outputPath}`,
			);
		}
		paths.add(output.outputPath);
		if (Buffer.byteLength(output.rendered) > corpusLimits.pageBytes) {
			throw new Error(
				`Page output exceeds the supported size (${Math.ceil(corpusLimits.pageBytes / 1024 / 1024)}MB): ${output.outputPath}`,
			);
		}
	}
}

async function createCleanStage(config: PipelineConfig): Promise<string> {
	const outDir = resolve(config.outDir);
	const parent = dirname(outDir);
	await assertSafeParent(parent, parent, config.outDir);
	const stage = join(
		parent,
		`.${basename(outDir)}.docsnap-stage-${process.pid}-${randomUUID()}`,
	);
	await mkdir(stage, { mode: 0o700 });
	return stage;
}

async function commitCleanOutput(
	stage: string,
	manifest: string,
	summary: string,
	config: PipelineConfig,
) {
	await atomicWrite(join(stage, runFiles.manifest), manifest, stage);
	await atomicWrite(join(stage, runFiles.summary), summary, stage);
	const outDir = resolve(config.outDir);
	const backup = `${outDir}.backup-${process.pid}-${randomUUID()}`;
	await commitMoves(outDir, "directory", [
		{ from: outDir, to: backup },
		{ from: stage, to: outDir },
	]);
}

async function commitWrites(writes: StagedWrite[], root: string) {
	const moves: Move[] = [];
	for (const write of writes) {
		await assertSafeParent(dirname(write.target), resolve(root), write.target);
		let info: Awaited<ReturnType<typeof lstat>> | undefined;
		try {
			info = await lstat(write.target);
		} catch (error) {
			if (!isNotFound(error)) throw error;
		}
		if (info && !info.isFile() && !info.isSymbolicLink())
			throw new Error(`Refusing to replace non-file output: ${write.target}`);
		if (info)
			moves.push({
				from: write.target,
				to: `${write.target}.${process.pid}.${randomUUID()}.backup`,
			});
		if (write.temp) moves.push({ from: write.temp, to: write.target });
	}
	await commitMoves(root, "files", moves);
	await Promise.all(
		writes
			.filter((write) => !write.temp)
			.map((write) => pruneEmptyParents(dirname(write.target), resolve(root))),
	);
}

export async function recoverInterruptedOutput(outDir: string) {
	const path = transactionPath(outDir);
	try {
		await lstat(path);
	} catch (error) {
		if (!isNotFound(error)) throw error;
		try {
			await lstat(`${path}.next`);
		} catch (nextError) {
			if (isNotFound(nextError)) return;
			throw nextError;
		}
	}
	assertSafeRoot(
		resolve(outDir),
		`Refusing to recover unsafe output directory: ${outDir}`,
	);
	await assertTrustedMutationPath(
		dirname(resolve(outDir)),
		"Refusing untrusted output recovery path",
	);
	const lock = await acquireOutputLock({ outDir });
	try {
		await recoverOutput(outDir);
	} finally {
		await releaseOutputLock(lock);
	}
}

async function pruneEmptyParents(start: string, root: string) {
	for (
		let dir = start;
		dir !== root && isInsideOrSame(root, dir);
		dir = dirname(dir)
	) {
		try {
			await rmdir(dir);
		} catch {
			return;
		}
	}
}

async function cleanupStagedWrites(writes: StagedWrite[]) {
	await Promise.all(
		writes.map((write) =>
			write.temp ? rm(write.temp, { force: true }) : undefined,
		),
	);
}

async function assertSafeOutputRoot(outDir: string, raw: string) {
	if (isAbsolute(raw)) return;
	if (!(await realPathIsInside(await realpath(process.cwd()), outDir))) {
		throw new Error(`Refusing to write outside current directory: ${raw}`);
	}
}

async function assertSafeParent(parent: string, root: string, raw: string) {
	await assertRealPathInside(
		await realpath(root),
		parent,
		`Refusing to write outside output directory: ${raw}`,
	);
}

async function assertSafeCleanDir(outDir: string, config: PipelineConfig) {
	if (isInsideOrSame(outDir, resolve(process.cwd()))) {
		throw new Error(
			`Refusing to clean unsafe output directory: ${config.outDir}`,
		);
	}
	if (!(await outputDirHasContent(outDir))) return;
	const prior = await loadPrior({ ...config, clean: false });
	const owned =
		prior.reason === "seed_mismatch" && prior.seedUrl
			? await loadPrior({ ...config, clean: false, seedUrl: prior.seedUrl })
			: prior;
	if (owned.enabled) {
		const files = new Set([
			runFiles.summary,
			runFiles.manifest,
			...owned.records.map((record) => record.outputPath),
		]);
		const directories = new Set<string>();
		for (const file of files) {
			const parts = file.split("/");
			for (let index = 1; index < parts.length; index++) {
				directories.add(parts.slice(0, index).join("/"));
			}
		}
		if (await containsUnownedFiles(outDir, "", files, directories)) {
			throw new InputError(
				`Refusing to clean a DocSnap corpus with files not recorded in its manifest: ${config.outDir}`,
				"Move unrelated files yourself before replacing this corpus.",
			);
		}
		return;
	}
	throw new InputError(
		`Refusing to clean a directory that is not a valid DocSnap corpus: ${config.outDir}`,
		"Choose a new output directory. Move unrelated files yourself before replacing this directory.",
	);
}

async function containsUnownedFiles(
	root: string,
	parent: string,
	files: Set<string>,
	directories: Set<string>,
): Promise<boolean> {
	for (const entry of await readdir(join(root, parent), {
		withFileTypes: true,
	})) {
		const path = parent ? `${parent}/${entry.name}` : entry.name;
		if (entry.isFile() && entry.name === ".DS_Store") continue;
		if (entry.isDirectory()) {
			if (
				!directories.has(path) ||
				(await containsUnownedFiles(root, path, files, directories))
			)
				return true;
		} else if (!entry.isFile() || !files.has(path)) {
			return true;
		}
	}
	return false;
}

function isNotFound(cause: unknown) {
	return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}
