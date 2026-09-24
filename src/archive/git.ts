import { InputError } from "../core/errors.ts";

export type GitResult = { stdout: string; stderr: string; code: number };

// Settings every call runs with. Archive commits happen unattended, often
// from a scheduled job: no hook, file-system monitor, or signing program
// runs, whatever the repository's configuration says.
const unattended = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"commit.gpgsign=false",
];

// Runs git in repo without a terminal: no pager, no editor, no prompt. Of
// the caller's GIT_ variables only the commit identity and dates pass, so
// none can point git at another repository, index, configuration, or
// program.
export async function git(
	repo: string,
	args: string[],
	options: { allowFailure?: boolean } = {},
): Promise<GitResult> {
	let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		child = Bun.spawn(["git", "-C", repo, ...unattended, ...args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...withoutGitVariables(process.env),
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

const commitVariable = /^GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)$/;

function withoutGitVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(env).filter(
			([name]) => !name.startsWith("GIT_") || commitVariable.test(name),
		),
	);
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
