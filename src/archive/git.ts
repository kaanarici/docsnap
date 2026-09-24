import { InputError } from "../core/errors.ts";
import { type CommandResult, runCommand } from "../core/process.ts";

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
): Promise<CommandResult> {
	let result: CommandResult;
	try {
		result = await runCommand(["git", "-C", repo, ...unattended, ...args], {
			...withoutGitVariables(process.env),
			GIT_TERMINAL_PROMPT: "0",
			GIT_PAGER: "cat",
			GIT_EDITOR: "true",
			LC_ALL: "C",
		});
	} catch {
		throw new InputError(
			"git is not installed or not on PATH",
			"Install git to use the archive.",
		);
	}
	const { code, stdout, stderr } = result;
	if (code !== 0 && !options.allowFailure)
		throw new Error(`git ${args[0]} failed: ${stderr.trim() || stdout.trim()}`);
	return result;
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
