# Privacy Policy for WhatSave

WhatSave does not collect, transmit, or sell any data.

## What the extension does

WhatSave runs only on web.whatsapp.com, inside your own already logged in
WhatsApp Web session. When you choose a chat and click download, it reads
message and media data that WhatsApp Web itself already loaded into your
browser for that chat, and saves the media files to your own computer using
the browser's built in downloads feature.

## What the extension does not do

- It does not send any data to any server, developer, or third party.
- It does not use analytics, telemetry, or tracking of any kind.
- It does not read or touch any website other than web.whatsapp.com.
- It does not store your messages or media anywhere except the files it
  saves directly to your own Downloads folder.

## What stays in your browser

To offer download history, skipping files you already saved, and resuming
an interrupted run, WhatSave keeps a small amount of data in the browser's
local extension storage on your own computer:

- a list of past runs (date, chat names, file counts and total size),
- fingerprints of files already downloaded (WhatsApp's file hash or message
  id, never the file itself),
- the queue of an unfinished run (chat names and message ids).

This never leaves your device. ZIP passwords are never stored. You can
clear history and the downloaded-files list from the popup, and removing
the extension deletes all of it.

## Permissions

- `downloads`: used to save the files you choose to download.
- `storage` and `unlimitedStorage`: used for the local history, downloaded
  files list and saved queue described above.
- `activeTab` and `scripting`: used to run the extension's logic on the
  WhatsApp Web tab you have open.
- Host permission for `web.whatsapp.com`: the extension only ever runs on
  this site.

## Contact

Questions can be raised as an issue on the GitHub repository:
https://github.com/Jstarzz/whatsave

Last updated: December 2026.
