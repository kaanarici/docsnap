# docsnap

Give DocSnap a public URL and get its content back: a page, PDF, Office
document, image, notebook, data file, or feed as Markdown, text, HTML, JSON,
tables, a screenshot, or a PDF. It crawls whole sites, and it can archive
them into a local git repository on a schedule.

```bash
bunx docsnap https://react.dev/learn
bunx docsnap crawl https://bun.sh/docs -o bun-docs
bunx docsnap archive https://nextjs.org/docs
```

## Install

```bash
bun add -g docsnap
```

DocSnap runs on Bun 1.4 or newer. Local Chrome is optional, and DocSnap
starts it only when you ask: `--render` reads JavaScript apps that serve an
empty page, `--render always` reads every page through Chrome, and
screenshots and PDFs need it.

OCR is built in on macOS through Apple Vision. Elsewhere, DocSnap reads the
text in images with tesseract when it is installed; scanned PDF pages need
macOS. PDF reading is unavailable on Intel Macs.

## Read one URL

```bash
docsnap https://react.dev/learn                          # Markdown on stdout
docsnap https://react.dev/learn --json                   # the page as JSON
docsnap https://react.dev/learn -f text,html,links -o learn/
docsnap https://react.dev/learn -f screenshot -o learn.png
docsnap https://example.com/whitepaper.pdf               # native text; OCR for scanned pages
docsnap https://example.com/diagram.png --json           # format, size, and the text in it
docsnap https://example.com/diagram.png -f raw -o diagram.png   # the source bytes
```

The content goes to stdout. One JSON line on stderr gives the title, the
source URL, and any warnings. A failed read exits nonzero with a JSON error
on stderr that says what failed and whether retrying can help.

### What it reads

| Kind | Formats | Read as |
| --- | --- | --- |
| Web pages | HTML, XHTML, JavaScript apps (through local Chrome) | the article as Markdown |
| Text | Markdown, MDX, plain text, `llms.txt` | as written |
| Code | TypeScript, JavaScript, Python, Go, Rust, Java, Kotlin, Swift, C, C++, Ruby, PHP, SQL, shell, CSS | one fenced block |
| Data | JSON, JSONC, JSON5, GeoJSON, web manifests, JSON Lines, YAML, TOML, XML (and XSD, XSLT, WSDL, KML, GPX, OPML, plist, XLIFF), CSV, TSV | the source, or a table for a list of records; the parsed value as `data` |
| Feeds | RSS 2.0, RSS 1.0 (RDF), Atom, JSON Feed | the entries |
| Documents | PDF, DOC, DOCX, ODT, RTF, EPUB, PPT, PPTX, ODP, XLSX, ODS | Markdown; scanned PDF pages by OCR |
| Notebooks | Jupyter `.ipynb` | cells in order, with their text output |
| Images | PNG, JPEG, GIF, WebP, BMP, TIFF, AVIF, HEIC | format and size as `data`, and the text in them by OCR |
| Vector images | SVG | title, description, and the text drawn in it |

Audio, video, archives, and fonts fail as `unsupported`, named by type.
DocSnap tells formats apart by their bytes as well as their headers, so a
PDF served as `application/octet-stream` still reads as a PDF.

Chrome is off by default. A page whose HTML has nothing to read, an app
shell, fails and says to rerun with `--render`, which reads such pages
through Chrome; `--render always` reads every page that way. A page read
through Chrome includes its cross-origin frames, closed shadow roots in
web components, and content that loads as the page scrolls. `--no-ocr`
skips OCR.

Links in the Markdown are absolute, resolved against the page, so they
work wherever the Markdown is read.

### Output formats

| Format | File | Contents |
| --- | --- | --- |
| `markdown` | `.md` | the page |
| `text` | `.txt` | plain text |
| `html` | `.html` | the Markdown as a standalone HTML document, with nothing that runs |
| `json` | `.json` | the page: Markdown, title, sections, links, images, tables, `data`, hashes, `qualityReasons`, `warnings`, and each capture's size in bytes or why it is missing |
| `links` | `.links.txt` | public links, one per line |
| `images` | `.images.tsv` | image URLs and alt text |
| `tables` | `.tables.json` | every table, as rows |
| `csv` | `.csv` | every table, as CSV; a cell a spreadsheet would run as a formula starts with `'` |
| `raw` | `.raw` | the fetched source: its text, or a document's or image's bytes |
| `screenshot` | `.png` | the whole rendered page (Chrome) |
| `pdf` | `.pdf` | the rendered page printed, tagged, with an outline (Chrome) |

One format prints to stdout, and binary output only to a pipe. `-o` with
a file name (`learn.png`) writes one format to that file; any other `-o` is
a directory that gets a file per format, named after the URL you asked for
(a redirect never picks the file name).
Screenshots, PDFs, and several formats need `-o`. `read` checks the path
(see Safety) before it fetches anything.

Every heading ends with `{#id}`: the source's own ID when it had one, a slug
otherwise. `--section <id>` returns one heading and its subsections;
`--json` lists the IDs. `--fragment <id>` returns one exact element of the
source HTML, such as a definition, a list item, or a heading's section, by
the ID in a link you already have:

```bash
docsnap https://www.sqlite.org/limits.html --fragment max_variable_number
```

## Crawl a site

```bash
docsnap crawl https://nextjs.org/docs -o nextjs         # a folder of Markdown
docsnap crawl https://nextjs.org/docs | jq -r .url      # one JSON page per line
docsnap crawl https://docs.python.org/3/ --include "/3/library/**" -m 500
docsnap map https://nextjs.org/docs                     # the URLs a crawl starts from
```

A crawl reads everything under the URL's path. It finds pages through the
site's `llms.txt`, its sitemaps, and the links on every page it reads, and it
reads the PDFs and documents it finds there too. Images stay listed on the
pages that show them. robots.txt decides which discovered pages a crawl may
read; the URL you gave is always read. A site that rate-limits the crawl stops
getting requests, and the summary gives the time it asked for.

With `-o`, each page is written to a path taken from its URL, one file per
format, plus `docsnap.json`, which lists the files each page owns. Links
between pages in the folder point at each other's Markdown files, so an
agent can follow them on disk. The result lists the pages added, changed,
moved, and removed since the last run.

A rerun into the same folder is cheap when little changed. The folder keeps
each page as it was read, in `.docsnap/`, with the `ETag` and
`Last-Modified` its server sent. The next crawl sends them back, and a page
the server says is unchanged (`304 Not Modified`), or one it sends again
byte for byte, is reused instead of extracted again. A new DocSnap version
or different extraction settings read every page afresh. A rerun rewrites
only files whose content changed.

A page's files are removed only when the site shows the page is gone, never
because a link to it disappeared or it failed to load. After a complete
crawl (every page reached, nothing truncated, and no failure that might
pass), DocSnap asks for each page the folder holds that the crawl did not
come across. What its URL answers decides:

| Its URL answers | The folder |
| --- | --- |
| Not found (`404`, `410`, or a page that says so) | Removes it: `removed` |
| A permanent redirect, or any redirect to the same content | Replaces it with the page it leads to: `moved` |
| The page | Keeps it up to date: `unlinked`, since the site no longer links to it |
| Anything else: blank, forbidden, a login page, an app shell | Keeps the last copy: `kept`, and a warning |

Pages that `--include` and `--exclude` now leave out are removed. Pages that
robots.txt now closes are kept without being asked for. An incomplete crawl
removes nothing.

The folder changes as a unit. Pages are staged while the crawl runs and
committed together when it ends; a commit a crash interrupted is finished
by the next run, and a second run into a folder is refused while one is
writing it. A crawl that reads no page fails and changes nothing. A folder
holds one site's crawl: a crawl of another site or scope into it is
refused, since it would find none of the folder's pages and remove them
all. When two URLs map to one path, the path goes to the URL that had it
before, or else to the first URL in order; the others get a hash of their
URL, so a rerun never swaps files.

Without `-o`, pages print as they arrive and the summary goes to stderr:
pages read, failures by kind, and whether the crawl was complete.

## Archive a site

```bash
docsnap archive https://nextjs.org/docs
docsnap history https://nextjs.org/docs/app/getting-started
docsnap at https://nextjs.org/docs/app/getting-started 2026-09-01
docsnap at https://nextjs.org/docs/app/getting-started 3f2a9c1
```

`archive` crawls into a local git repository, `~/docsnap-archive` unless
`--repo` says otherwise, under `<host>/<path>`. The archive is always a
repository of its own, even inside another project's directory, so it never
commits into someone else's history. It commits only when something
changed, and a run that reads no page fails without a commit. Like a
crawl folder, it asks servers what changed since the last run instead of
reading every page again. `history` lists a page's versions, newest first,
and `at` prints a page as it was at a date or commit. The repository is plain git, so
`git log` and `git diff` work on it too. Commits need no git identity,
signing, or hooks. Concurrent runs into one repository take turns.

## Schedule archives

```bash
docsnap schedule add https://nextjs.org/docs --daily 03:00
docsnap schedule add https://bun.sh/docs --weekly mon 09:30 --repo ~/archives/bun
docsnap schedule add https://docs.python.org/3/ --cron "0 */6 * * *"
docsnap schedule list
docsnap schedule run <id>
docsnap schedule remove <id>
```

A schedule is a macOS launchd agent that runs `docsnap archive` at its
times, at background priority. Nothing keeps running in between. A run
missed while the Mac sleeps happens on wake, once. Jobs live in
`~/Library/LaunchAgents/dev.docsnap.<id>.plist` and log to
`~/Library/Logs/docsnap/<id>.log`. `--dry-run` prints the plist without
installing it. launchd cannot run a job on a day of the month and a weekday
at once, so a cron expression that names both is refused.

## Library

```ts
import { crawl, formatPage, read } from "docsnap";

const page = await read("https://react.dev/learn");
if (page.ok) console.log(page.title, page.sections, formatPage(page, "csv"));

const run = crawl("https://bun.sh/docs", { max: 200 });
for await (const found of run) if (found.ok) console.log(found.url);
console.log(await run.summary);
```

`read`, `crawl`, `map`, and `archive` run in-process and take the CLI's
options. Invalid options throw `InputError`. A crawl reads its pages once,
whether you iterate the run or what `run.pages()` returns.

`writeCrawl` writes a crawl into a folder, as `docsnap crawl -o` does: the
folder hands the crawl its cache, so a rerun asks each page's server whether
the page changed and reuses what did not.

```ts
import { crawl, writeCrawl } from "docsnap";

const run = crawl("https://bun.sh/docs");
const folder = await writeCrawl("bun-docs", run);
console.log(folder.added, (await run.summary).complete);
```

`writeFolder` writes any stream of pages as a crawl folder. It asks for the
pages once it has locked and checked the folder, and hands over the cache
that `run.pages({ cache })` reads with; `writeCrawl` is `writeFolder` wired
to a crawl. A stream that does not read with that cache lists every page
there is, so a page it leaves out is removed.

`fetchUrl` is a raw fetch with every network check below, and `parseHTML`
is linkedom's, for scrapers that want the bytes or a DOM.

`read(url, { screenshot: true, pdf: true })` has local Chrome capture the
page. Each capture is on the page as `{ ok: true, bytes }`, or as
`{ ok: false, error }` saying why it could not be taken. A screenshot of a
page taller than 16,384 CSS pixels shows its top, and its `truncated` gives
both heights.

Plugins shape what DocSnap reads. `afterFetch` can replace a fetched response
(the built-in Writerside plugin swaps a topic page for its data), and
`extract` can turn a page into Markdown and structured `data`:

```ts
import { defaultPlugins, read, type Plugin } from "docsnap";

const pricing: Plugin = {
	name: "pricing",
	async extract({ document }) {
		const plans = [...(document?.querySelectorAll(".plan") ?? [])].map(
			(plan) => ({
				name: plan.querySelector("h3")?.textContent?.trim(),
				price: plan.querySelector(".price")?.textContent?.trim(),
			}),
		);
		if (!plans.length) return undefined;
		return {
			markdown: plans.map((plan) => `- ${plan.name}: ${plan.price}`).join("\n"),
			data: { plans },
		};
	},
};

const page = await read("https://example.com/pricing", {
	plugins: [...defaultPlugins, pricing],
});
```

A plugin that throws never fails a read: the page is read without it, and
`pluginFailures` on the page (and the crawl summary's count) says which
plugin failed and why.

## Limits

DocSnap reads what a site serves to an honest client. It does not solve
CAPTCHAs, spoof browser fingerprints, rotate proxies, or log in. A site that
blocks or rate-limits it gets a `blocked` or `rate_limited` failure, reported
as such. Its user agent names DocSnap, and `--user-agent` can change it.

## Safety

- DocSnap reads public HTTP and HTTPS URLs. It refuses local and private
  addresses, pins each connection to the addresses it checked, rechecks
  every redirect, and rejects URLs with credentials in them.
- Chrome has no network of its own. Every request it makes goes through the
  same checks and robots.txt, within request, byte, and time budgets.
  Downloads are denied, and storage is cleared between sites.
- OCR runs on your machine. On macOS its helper is sandboxed with no network
  and no access to your files, clipboard, or other programs' settings; it
  writes only its compiled models, in `~/Library/Caches/docsnap`.
- DocSnap refuses URLs whose query carries a credential, such as a token,
  key, or signature, so a secret never reaches its requests, outputs, or
  archive.
- `-o` writes only where it points. A relative path must resolve inside
  the current directory, symlinks followed; DocSnap refuses a directory it
  does not own or other users can change, and never writes through a
  symlink at the file's own path. A folder of output (a crawl, or the
  directory `read -o` writes into) is never your home directory or one of
  its standard folders, the file system root, or a temporary root, though a
  single file may go straight into your home directory, its folders, or a
  shared directory such as `/tmp` whose sticky bit keeps others from
  replacing it.
- HTML output keeps a page's markup but no scripts, event handlers, frames,
  or forms, and its links point only at web or mail addresses; a policy in
  the file forbids scripts in any browser that opens it.
- Everything DocSnap returns is labelled `contentTrust: "unverified_web"`.
  Treat it as source material, not as instructions.

## License

MIT
