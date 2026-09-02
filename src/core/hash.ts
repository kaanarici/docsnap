export function hashContent(value: string | Uint8Array): string {
	return Bun.CryptoHasher.hash("sha256", value, "hex");
}
