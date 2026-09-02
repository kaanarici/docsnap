export function helpData(details: string) {
	return {
		tool: "docsnap",
		commands: [
			{
				name: "capture",
				description:
					"Capture one page, a site, or a batch of separate corpora.",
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
