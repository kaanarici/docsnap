// What a command printed and how it exited.
export type CommandResult = { code: number; stdout: string; stderr: string };

// Runs argv to completion with no input, and collects what it printed.
// Throws when the program cannot be started at all.
export async function runCommand(
	argv: string[],
	env?: Record<string, string | undefined>,
): Promise<CommandResult> {
	const child = Bun.spawn(argv, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		...(env ? { env } : {}),
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, stdout, stderr };
}
