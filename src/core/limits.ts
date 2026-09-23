// Links and images kept per page, and the most URLs one index may list.
export const maxLinksPerPage = 2_000;
export const defaultCrawlMax = 10_000;
export const maxCrawlPages = 100_000;
// The largest data source (JSON, YAML, XML...) whose parsed value a page
// carries as data. Bigger sources keep only their Markdown.
export const maxDataChars = 4 * 1024 * 1024;
// Scanned PDF pages one document may read by OCR; later ones stay unread.
export const maxOcrPages = 200;
