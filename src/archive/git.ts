import { InputError } from "../core/errors.ts";

export type GitResult = { stdout: string; stderr: string; code: number };

// Runs git without a terminal: no pager, no editor, no signing prompt, no
// hooks. Archive commits happen unattended, often from a scheduled job.
export async function git(
	repo: string,
	args: string[],
	options: { allowFailure?: boolean } = {},
): Promise<GitResult> {
	let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		child = Bun.spawn(["git", "-C", repo, ...args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: "0",
				GIT_PAGER: "cat",
				GIT_EDITOR: "true",
				LC_ALL: "C",
			},
		});
	} catch {
		throw new InputError(
			"git is not installed or not on PATH",
			"Install git to use the archive.",
		);
	}
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0 && !options.allowFailure)
		throw new Error(`git ${args[0]} failed: ${stderr.trim() || stdout.trim()}`);
	return { stdout, stderr, code };
}

// The identity archive commits use when git has none configured.
export async function commitIdentity(repo: string): Promise<string[]> {
	const email = await git(repo, ["config", "user.email"], {
		allowFailure: true,
	});
	return email.code === 0 && email.stdout.trim()
		? []
		: ["-c", "user.name=DocSnap", "-c", "user.email=docsnap@localhost"];
}
