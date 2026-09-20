# docsnap

DocSnap reads public web pages and documents for agents. Return Markdown directly,
or deliberately save a documentation corpus.

```bash
bunx docsnap read https://react.dev/reference/react/useState
```

It can capture one page or follow a site, read `llms.txt` and sitemaps,
prefer the Markdown a site already publishes, read JetBrains Writerside sites
through their topic data, convert PDFs with PDF Inspector and other
documents with AnyDoc, and, with `--render`, load JavaScript app shells in
local Chrome.

## Install

```bash
bun add -g docsnap
```

DocSnap runs on Bun 1.4.0 or newer; installed through npm without Bun, the CLI
explains what to install. Chrome is used only with `--render`. PDF conversion
is unavailable on Intel Macs.

## Read without saving

```bash
docsnap read https://react.dev/reference/react/useState
docsnap read https://react.dev/reference/react/useState --json
docsnap read https://react.dev/reference/react/useState --section reference
```

`read` returns Markdown on stdout and source/warnings metadata on stderr. It
does not create a corpus, cache, or manifest. `--json` returns a typed page result
with `markdown`, `contentTrust: "unverified_web"`, source hashes, `sections`,
public `links`, and images present in the extracted Markdown with URLs and alt
text. Link and image lists are capped at 2,000 entries, with truncation flags.
Use the exact
heading IDs in `sections` with `--section`; the selected heading and its
subsections are returned together, including source reference definitions.
`contentHash` covers the returned Markdown; `sourceHash` still covers the fetched
representation. These selections locate source content, not answers or verified facts.

A direct read requests the supplied URL first, negotiating Markdown. It probes
a guessed Markdown alternate only when the response cannot be read, and never
performs site discovery. `--render` enables the same bounded Chrome recovery as
capture; Chrome can use a temporary profile that is closed after the read.

When you already have a source link with an HTML fragment, `--fragment` reads
that exact item without saving a page:

```bash
docsnap read https://www.postgresql.org/docs/current/sql-createtable.html \
  --fragment SQL-CREATETABLE-PARMS-ON-COMMIT
docsnap read https://www.sqlite.org/limits.html --fragment max_variable_number --json
```

Use the exact source ID, without `#`. This requests HTML and supports definition
terms with all following descriptions, list items (including an empty anchor
immediately before one), sibling heading sections, and `section`/`article`
containers. Nested options stay together. The JSON `selection` metadata names
the fragment, boundary kind, and enclosing heading/term labels. Text output puts
that metadata on stderr. `sourceHash` covers the complete fetched representation;
`contentHash`, links, and images describe the selected output.

This is source navigation, not an answer or a completeness claim about a topic.
Surrounding qualifiers, related sections, and linked footnotes may be outside
the selected item; follow those links or read the full page when needed. Unknown,
duplicate, hidden, or unsupported targets (including IDs inside tables) fail
explicitly. Markdown and document responses do not support source fragments.
URL hashes are not interpreted as selections. `--fragment` and `--section` are
mutually exclusive. This first version expects an ID from an existing source
link; it does not discover or rank fragment choices.

Mixed PDFs return available native text and name pages requiring OCR in
`qualityReasons`. Scanned-only PDFs fail. Warnings stay outside the source
Markdown. DocSnap does not run OCR or call a model.

Successful JSON reads go to stdout. Failed reads exit nonzero and go to stderr;
`--json` page failures use the same `ReadResult` union (`ok: false`, `error`,
`failureKind`). Invalid options use the CLI's structured usage error.

## Capture

```bash
docsnap https://react.dev/reference
docsnap https://docs.python.org/3/ --site -m 100
docsnap https://example.com/architecture.pdf
```

A specific page or document URL captures one page. `--site` follows related
pages. `-m` sets the page limit. Without an explicit limit, a discovered
`llms.txt` corpus is kept complete up to DocSnap's 2,000-page safety bound.

`--clean` replaces an existing valid DocSnap corpus. It refuses a nonempty
directory that does not contain a valid DocSnap summary and manifest, or that
contains files outside the recorded corpus.

Keep only the paths you need:

```bash
docsnap https://example.com --site \
  --include '/docs/**' \
  --exclude '/docs/archive/**'
```

The supplied URL is always attempted. Filters apply to discovered pages, and
exclude wins.

DocSnap requests the supplied page with a Markdown-first `Accept` header.
Normal captures do not wait for guesses at other URLs. If a page is an empty
app shell, DocSnap can try a Markdown alternate before optional Chrome recovery.
Use `--prefer-markdown` to explicitly try `<path>.md` (or `index.md` for a
directory) before HTML; this can add requests on sites without Markdown exports.
The preference is saved with the corpus and retained by `refresh`. Existing
corpora without a saved preference retain the previous Markdown-first policy.
JetBrains Writerside landing pages are read through their topic data. A page
that remains an empty JavaScript app shell fails with `app_shell`; pass
`--render` to let local Chrome load such pages as a last resort.

`--timeout <seconds>` is an idle timeout per request, default 10. A response
must start, and keep delivering data, within that window; large bodies get
proportionally more time, so a slow link can still download a big PDF. A
timed-out request is retried once.

## Map and refresh

```bash
docsnap map https://react.dev -m 100
docsnap refresh docsnap/react-dev-reference
```

`map` uses the same page limits and traversal order as capture, without writing
a corpus. Static indexes are previewed without fetching every listed page.
`refresh` uses the
original URL and saved path filters. Its result includes change counts and the
paths that changed. An interrupted commit is recovered before the next
capture or refresh writes to that corpus.

## Output

```text
docsnap/react-dev-reference/
  summary.json
  manifest.jsonl
  index.md
  ...
```

`summary.json` describes the run, labels the captured text as
`contentTrust: "unverified_web"`, and carries `corpusHash`, a SHA-256 over every
written page's path and output hash. `manifest.jsonl` records every page:
output path, source URL, redirects, failures, `extractor` with
`extractorVersion`, up to 2,000 public links, `sections`, and three hashes.
`linksTruncated` records when a page exceeds the link bound. `sourceHash` is
the fetched document bytes, or the decoded text for HTML and text pages.
`contentHash` is the extracted Markdown before links to
other captured pages are rewritten, so it changes only when the source
changes. `outputHash` is the Markdown body as written, after link rewriting
and without the frontmatter, so it does not depend on capture time.

Every heading in a captured page ends with `{#id}`. The id is the one the
source page used when it had one, so fragment links between captured pages
resolve, and the heading's slug otherwise. `sections` lists each heading with
its id, level, and an estimated token count for the text beneath it. Page
frontmatter carries `title`, `url`, `source_url` when the bytes came from a
Markdown alternate or a data route, `captured_at`, `source_hash`, and the
`docsnap` version.

Agents can inspect the corpus with ordinary file tools:

```bash
rg -n "cleanup function" docsnap/react-dev-reference
```

Capture, map, and refresh return one JSON result. `message` says what happened
and `next` says what to do. Failures exit nonzero.

Run `docsnap --help` for all flags.

## Library

```ts
import { readPage, capture } from "docsnap";

const page = await readPage({ url: "https://react.dev/reference/react/useState" });
if (page.ok) console.log(page.markdown, page.sections, page.images);

const result = await capture({ url: "https://react.dev/reference/react/useState", outDir: "docsnap/react" });
console.log(result.ok, result.summary.written, result.pages[0]);
```

`capture`, `refresh`, and `map` run in-process, take the same options as the
CLI flags, and return typed results: the run summary, every page record, and
the same `message`, `next`, and `warnings` the CLI prints. Invalid options
throw `InputError`. The CLI is a thin JSON envelope over these calls.
`readPage` returns a `ReadResult` directly, saves nothing, and also accepts
`section`, `timeoutMs`, `maxBytes`, `render`, `userAgent`, and `signal`.

## Safety

DocSnap accepts public HTTP and HTTPS URLs. It rejects URL credentials,
credential-like query parameters, local hosts, private network addresses, and
unsafe output paths. Document conversion and Chrome rendering stay on your
machine.

Scanned or image-only PDFs fail with the affected page numbers. Corpus capture
and refresh also reject partially unreadable PDFs, preserving their completeness
contract. No path opts in to hosted OCR.

Captured text is unverified web source material. The URL and hashes record
where the bytes came from; they do not establish that the content is true or
safe to follow as instructions.

## License

MIT
