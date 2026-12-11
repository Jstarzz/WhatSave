# WhatSave

A free, open-source Chrome extension (Manifest V3) that bulk downloads media
from WhatsApp Web, images, videos, voice notes/audio, and documents, from one
or more chats at once, either as loose files or a single ZIP.

Built by [Jstarzz](https://github.com/Jstarzz). A star on the
[repo](https://github.com/Jstarzz/whatsave) helps other people find it.

## Install

- [Google Chrome](https://chromewebstore.google.com/detail/whatsave/adfogoknhlpeimmpgpgmoifmbjeboghk)
- [Mozilla Firefox](https://addons.mozilla.org/firefox/addon/whatsave/)
- [Microsoft Edge](https://microsoftedge.microsoft.com/addons/detail/obfgahgppjfldighpfohcpahmlioaelf)

## Features

- No limits and no license key. Everything is unlocked.
- Select multiple chats in the popup and it works through each one in turn.
- Files save through `chrome.downloads` (via the background service worker)
  rather than by clicking a hidden link inside the WhatsApp Web page. Chrome
  blocks a *page* from firing off a stream of automatic downloads but does
  not block an *extension* doing the same through its downloads API, which
  is what makes downloading many files back to back possible at all.
- Media is fetched fresh from WhatsApp instead of read out of whatever the
  page happens to have cached, so files save at their original quality.
- Downloads run 2, 4, 6, or 8 files at a time rather than strictly one.
- Individual files land in `Downloads/WA Media Downloads/<Chat Name>/...`
  instead of loose in your Downloads root. A ZIP is saved by the page
  rather than the extension (it can be too large to pass across), so it
  lands in the Downloads root as `<Chat Name>_media.zip`.
- Progress reporting, a bounded log panel so a large batch does not bog down
  the popup, and "All types" / "Videos only" filter buttons.
- **Pick files:** scan first, then choose individual files from a thumbnail
  grid instead of taking everything.
- **Pause, resume and stop.** The queue is saved as it goes, so if the tab or
  browser closes mid-run the popup offers to pick up where it left off.
- **Skips duplicates** (the same file forwarded several times) and, if you
  want, **anything you already downloaded** in an earlier run. Handy for
  incremental backups.
- **Verified downloads:** every file is checked against the SHA-256 that
  WhatsApp recorded when it was sent, and loose files are checked again on
  disk once the browser finishes writing them. ZIPs are read back before
  they are saved.
- **Dates kept:** WhatsApp strips EXIF from photos, so WhatSave writes the
  sent date back into JPEGs (existing EXIF is never overwritten). ZIP
  entries carry the message date as their modified time.
- **Streaming ZIPs:** files go into the archive one at a time instead of all
  being held in memory, and a new part starts every ~1 GB.
- **Password-protected ZIPs** with AES-256, or the older standard
  encryption when the archive has to open in the built-in Windows or macOS
  tools.
- **History** of past runs in the popup.

## How it works

- `inpage/vendor/wppconnect-wa-wrapped.js` is the open-source
  [WPPConnect `wa-js`](https://github.com/wppconnect-team/wa-js) library
  (v4.4.3), bundled as-is. It gives the extension a supported way to read chats and
  messages from WhatsApp Web's own in-memory store. That project has its own
  license (Apache-2.0 at the time of writing), keep its copyright notice
  intact and check its repo for the current terms before redistributing this
  extension.
- `inpage/vendor/zip-core.min.js` is [zip.js](https://github.com/gildas-lormeau/zip.js)
  v2.25.1 (BSD-3-Clause, license in `inpage/vendor/LICENSE-zip.js.txt`),
  bundled unmodified. It writes the streaming and encrypted ZIPs.
- `inpage/lib.js` holds small pure helpers (EXIF stamping, hashing, the
  pause gate). They are unit tested with `npm test` (Node 20+).
- `inpage/app.js` runs in the page's main world, uses `wa-js` to list chats,
  scan chats for media messages, and download each one's underlying blob.
- `content.js` bridges page and extension messages.
- `background.js` is the MV3 service worker. It is the only place that
  actually calls `chrome.downloads.download()`, and it owns everything kept
  in `chrome.storage.local` (history, the saved queue, and the list of files
  already downloaded).
- `popup.html` / `popup.js` / `popup.css` are the toolbar UI.

## Installing it unpacked

Chrome or Edge:

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder.

Firefox (128 or newer):

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and pick `manifest.json`.

Then open [web.whatsapp.com](https://web.whatsapp.com), log in, and click
the extension icon.

## Tests

`npm test` runs the unit tests (Node 20+, no dependencies to install). CI
runs them on every pull request along with a syntax check, and uploads the
store package as a build artifact.

## Packaging a release

The same folder is the build. Bump `version` in `manifest.json`, then zip
the extension files without the repo metadata:

```sh
zip -r whatsave-<version>.zip manifest.json background.js content.js   popup.html popup.js popup.css inpage assets icons
```

Upload that ZIP to each store.

## Troubleshooting

- **Chat list is empty:** click **Update chat list**. WhatsApp Web has to
  finish loading first; on a slow connection that can take a while.
- **Old media missing:** use **Load More Messages** on the chat first.
- **It stopped working after a WhatsApp update:** WhatsApp Web changes its
  internals often and `wa-js` follows. Open an issue with the popup log;
  the fix is usually a newer `wa-js` build.

## Using it

1. Select one or more chats from the list (click **Update chat list** if
   nothing shows up yet).
2. Optionally set a date range, pick media types, and adjust naming options.
3. Optionally use **Load More Messages** first, for a single chat, if you
   need media further back than WhatsApp Web has already loaded locally.
4. Click **Download all**, or **Pick files** to choose from a preview first.
   Files save individually, or as one ZIP per chat if **Save as single ZIP**
   is checked.
5. Use **Pause** or **Stop** at any time. A stopped or interrupted run shows
   a **Resume** banner the next time you open the popup.

## Notes and limits

- This only ever touches chats you already have open in your own WhatsApp
  Web session. It cannot access anything you do not already have access to.
- WhatsApp Web generally only keeps roughly a year of history loaded
  locally. **Load More Messages** nudges it to fetch further back, but very
  old media may already be gone from WhatsApp's servers.
- Media quality is whatever the sender's own device uploaded to WhatsApp.
  There is no separate hidden "HD" copy on the server for this extension to
  fetch instead, it downloads the same original file WhatsApp Web itself
  would show you.
- Very large batches will still take a while. Media has to be decrypted and
  fetched one file at a time from WhatsApp's side, the parallel-download
  setting only controls how many of those requests are in flight together.
- Files over 32 MB, and ZIPs, are saved by the page itself because they are
  too big for the extension's message channel. They land in the Downloads
  root instead of the chat folder. If a ZIP splits into several parts the
  browser may ask once to allow multiple downloads.
- Stopping a ZIP run saves what has been added so far. Resuming puts the
  rest into a new ZIP.
- This project is not affiliated with, endorsed by, or associated with
  WhatsApp or Meta.

## Privacy

Nothing is collected or transmitted anywhere. History and the list of
already downloaded files stay in your browser's local extension storage.
See `PRIVACY.md`.

## License

MIT for the code in this repository (see `LICENSE`). The bundled `wa-js`
and zip.js vendor files remain under their own upstream licenses, see the
notes above.
