export function helpData(details: string) {
	return {
		tool: "docsnap",
		commands: [
			{
				name: "read",
				description: "Read one page without saving a corpus.",
				writes: [],
			},
			{
				name: "capture",
				description: "Capture one page or a site.",
				writes: ["local corpus"],
			},
			{
				name: "map",
				description: "Discover capture candidates without writing a corpus.",
				writes: [],
			},
			{
				name: "refresh",
				description: "Recapture an existing corpus from its stored URL.",
				writes: ["local corpus"],
			},
		],
		details,
	};
}
