import { cp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

// Packs what consumers install: the built dist, the docs, and the licenses,
// under a manifest without the fields only development needs. Bun refuses
// to install a dependency whose manifest declares patchedDependencies, and
// linkedom, patched, is already bundled into dist. Arguments pass through to
// bun pm pack; relative --filename and --destination paths resolve from the
// directory this runs in.

const root = join(import.meta.dir, "..");
const stage = join(root, ".pack");
const files = ["dist", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.txt"];

const build = Bun.spawnSync(["bun", "scripts/build.ts"], {
	cwd: root,
	stdout: "inherit",
	stderr: "inherit",
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

const {
	private: _private,
	packageManager: _packageManager,
	scripts: _scripts,
	devDependencies: _devDependencies,
	patchedDependencies: _patchedDependencies,
	overrides: _overrides,
	dependencies: { linkedom: _linkedom, ...dependencies },
	...manifest
} = await Bun.file(join(root, "package.json")).json();
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root });

await rm(stage, { recursive: true, force: true });
await mkdir(stage);
for (const file of files)
	await cp(join(root, file), join(stage, file), { recursive: true });
await Bun.write(
	join(stage, "package.json"),
	`${JSON.stringify(
		{
			...manifest,
			files,
			dependencies,
			...(head.exitCode === 0
				? { gitHead: head.stdout.toString().trim() }
				: {}),
		},
		null,
		"\t",
	)}\n`,
);

const pathFlags = new Set(["--filename", "--destination"]);
const args = Bun.argv.slice(2).map((arg, index, all) => {
	const [flag, value] = arg.split("=", 2) as [string, string | undefined];
	if (pathFlags.has(flag) && value !== undefined)
		return `${flag}=${resolve(value)}`;
	return pathFlags.has(all[index - 1] ?? "") ? resolve(arg) : arg;
});
const pack = Bun.spawnSync(["bun", "pm", "pack", ...args], {
	cwd: stage,
	stdout: "inherit",
	stderr: "inherit",
});
process.exit(pack.exitCode ?? 1);
