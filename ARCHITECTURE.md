# Architecture

DocSnap reads a URL into a page (Markdown plus what it links to), crawls the
pages under a site's scope, and writes them into a folder or a git archive.
This is a map of where each of those lives and what holds them together.

## Layers

Each directory of `src/` is a layer. A layer imports only the layers above it
in this list; `test/architecture.test.ts` fails the build on any other import
and on any import cycle.

| Layer | Holds |
| --- | --- |
| `core` | Types, errors, URLs, Markdown scanning, hashing, locks, safe file reads. Imports nothing from DocSnap. |
| `security` | Which addresses are public. |
| `fetch` | HTTP over a transport pinned to the addresses it checked: redirects, robots.txt, retries, conditional requests, Markdown alternates. |
| `extract` | A response to a page record: HTML, documents, data files, feeds, notebooks, images. |
| `render`, `discover` | Local Chrome, and finding a site's pages. Neither uses the other. |
| `plugins` | Site adapters, as `afterFetch` and `extract` hooks. |
| `settings` | Options every entry point takes, resolved and checked once. |
| `read` | One URL to one page. |
| `crawl` | The pages under a scope, as a stream. |
| `write` | Output formats, and folders. |
| `archive` | A folder per crawl, committed to git. |
| `command` | The command-line grammar, which the CLI and scheduled jobs share. |
| `schedule` | launchd jobs that run the archive command. |
| `cli` | The executable. |
| `index.ts` | The library. |

## Reading one URL

`read/inspect.ts` reads a URL for both `read` and `crawl`:

1. **Fetch** (`fetch/candidate.ts`), unless discovery already did. A crawl
   with a cache sends the validators it stored; a `304` gives back the page
   whole (`read/reuse.ts`), and so do the same bytes sent again.
2. **Extract** (`extract/page.ts`). A document goes to its converter. A text
   response is parsed once in the format `extract/content.ts` detects, by
   one reader per format in an exhaustive `switch`. Plugins see the parsed
   source first, then discovery takes its links, then the reader builds the
   record (`extract/page-record.ts`).
3. **Recover.** An empty negotiated Markdown export is read again as HTML,
   and a page still unreadable is tried through its Markdown alternate.
4. **Render**, only when asked, since Chrome is opt-in (`render: "never"`
   by default). `"auto"` sends app shells to Chrome, `"always"` every HTML
   page, and a screenshot or PDF needs Chrome too.
   Chrome has no network of its own. Every request it makes is paused and
   answered by `render/relay.ts` over the same public-network transport,
   within the render's request and byte budgets.
5. **Page** (`read/page.ts`): the record plus the sections, images, and
   public links derived from its Markdown, and the captures asked for.

A record is `PageSuccess | PageFailure`, told apart by `ok`. A failure has a
`failureKind`, and the CLI's error code is that kind in capitals.

## Crawling

`crawl/crawl.ts` returns a `CrawlRun`: its pages, read once, by iterating
the run or through `pages({ cache })`, and a `summary` promise that settles
when they end. Discovery starts at once, so a caller can place its output
by the seed and scope before any page is read.

- **Discovery** (`discover/`) starts from the seed, then adds llms.txt
  entries, sitemaps, and the links of every page read. Everything must be in
  scope, allowed by the path filters, and allowed by robots.txt.
- **The queue** (`crawl/queue.ts`) takes URLs in discovery's order, each
  once. It keeps a line per origin so no origin runs past its share of the
  concurrency, and it looks ahead only as far as the concurrency. An origin
  that answers `429` gets no more requests.
- **Reads** run concurrently. A slot refills as soon as any read finishes,
  and pages are yielded as they settle, not in batches.

## Writing a folder

`write/folder.ts` writes any stream of pages. It asks for the pages only
once it holds the folder's lock, has finished any commit a crash
interrupted, and has checked that the folder holds this site and scope, and
it hands over the folder's cache with the request. `writeCrawl`, which the
CLI and the archive use, wires a crawl to it: the seed and scope discovery
found, the crawl read with that cache, and completeness from its summary.
Nothing in the folder changes until the crawl ends:

- Each page's files are staged in `.docsnap/staging` as the page arrives.
- When the stream ends, `settlePaths` gives each page its path. A URL keeps
  the path the folder's `docsnap.json` gave it. New URLs take the path their
  URL maps to (`write/paths.ts`); where several share one, the first URL in
  order gets it. Arrival order, which is network timing, never decides.
- Links between pages are pointed at each other's Markdown files.
- `write/commit.ts` writes a journal, then moves each staged file, removes
  what no page owns any more, and writes the indexes. Every step can run
  again, so the next run finishes a commit a crash interrupted. A journal
  that cannot be read stops the run instead.
- A lock (`core/lock.ts`) keeps a second run out while one writes.
- Only a complete crawl removes pages: every page reached, nothing
  truncated, and no failure that might pass. It removes the ones it has
  evidence against. The folder hands the crawl its pages with its cache; at
  its end the crawl asks for those it did not come across, and tells the
  cache which are gone or moved. Every other page it did not read is kept.

The folder also keeps each page's cache record (`write/cache.ts`), so the
next crawl can reuse what did not change. The cache is keyed by the
extraction settings and versions (`extract/versions.ts`), so a new DocSnap
version or different settings read every page afresh.

## Invariants

- **Network.** Every request goes through `fetch/transport.ts`, to public
  addresses only, pinned to the address that was checked, with every
  redirect checked again. That includes Chrome's requests and plugin
  fetches.
- **Untrusted data is parsed, not cast.** Files read back from disk, Chrome
  protocol events, and native bindings are checked with zod or type guards.
  Lint forbids `as`, `!`, and `any` in `src/`.
- **State files are never followed.** DocSnap's own state (`docsnap.json`,
  the journal, the cache, lock owners, the archive's run log) is read with
  `O_NOFOLLOW`, only as regular files, and with a size limit.
- **Output holds source content only.** Operational facts (quality reasons,
  warnings, plugin failures, change lists) go to the page's fields, the CLI
  output, and the summaries, never into the Markdown.
- **Absence is not evidence.** A crawl never infers that a page is gone from
  a missing link, a failed read, or a page that no longer reads as one.
- **An unchanged page makes an unchanged file.** Frontmatter leaves out the
  capture time, and a file is replaced only when its bytes changed.
