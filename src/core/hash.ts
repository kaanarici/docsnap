export function hashContent(value: string | Uint8Array): string {
	return Bun.CryptoHasher.hash("sha256", value, "hex");
}

// An eight-character suffix that keeps shortened names distinct.
export const shortHash = (value: string) => hashContent(value).slice(0, 8);
