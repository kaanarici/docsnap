# docsnap

DocSnap takes a public URL and leaves a folder of Markdown for an agent.

```bash
bunx docsnap https://react.dev/reference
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

For every page, DocSnap first tries the Markdown alternate a site may publish
(`<path>.md`, or `index.md` for a directory) and asks for `text/markdown`
before HTML. An origin that misses once is not probed again. JetBrains
Writerside landing pages are read through their topic data. A page that is still an empty JavaScript app shell
fails with `app_shell`; pass `--render` to let local Chrome load such pages as
a last resort.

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

Every command returns one JSON result. `message` says what happened and `next`
says what to do. Failures exit nonzero.

Run `docsnap --help` for all flags.

## Library

```ts
import { capture } from "docsnap";

const result = await capture({ url: "https://react.dev/reference/react/useState", outDir: "docsnap/react" });
console.log(result.ok, result.summary.written, result.pages[0]);
```

`capture`, `refresh`, and `map` run in-process, take the same options as the
CLI flags, and return typed results: the run summary, every page record, and
the same `message`, `next`, and `warnings` the CLI prints. Invalid options
throw `InputError`. The CLI is a thin JSON envelope over these calls.

## Safety

DocSnap accepts public HTTP and HTTPS URLs. It rejects URL credentials,
credential-like query parameters, local hosts, private network addresses, and
unsafe output paths. Document conversion and Chrome rendering stay on your
machine.

Scanned or image-only PDFs fail with the affected page numbers. The capture
path never opts in to AnyDoc's hosted OCR.

Captured text is unverified web source material. The URL and hashes record
where the bytes came from; they do not establish that the content is true or
safe to follow as instructions.

## License

MIT
