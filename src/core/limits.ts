// The longest URL DocSnap fetches or follows.
export const maxPublicUrlChars = 16_384;
// Links and images kept per page, and the most URLs one index may list.
export const maxLinksPerPage = 2_000;
export const defaultCrawlMax = 10_000;
export const maxCrawlPages = 100_000;
// The largest data source (JSON, YAML, XML...) whose parsed value a page
// carries as data. Bigger sources keep only their Markdown.
export const maxDataChars = 4 * 1024 * 1024;
// The most values a parsed source may expand to. YAML aliases let a few
// hundred bytes stand for millions of values, all written out in JSON.
export const maxDataValues = 500_000;
// Scanned PDF pages one document may read by OCR; later ones stay unread.
export const maxOcrPages = 200;
