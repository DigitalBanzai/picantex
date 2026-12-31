# Picantex

Capture web pages, open PDFs, annotate, hide data and save searchable PDFs: a Chrome extension that keeps everything
on your computer. No account, no ads, no statistics.

- **Website:** https://picantex.app
- **Chrome Web Store:** https://chromewebstore.google.com/detail/hgkjklfdkjllkonccjfipcfgcjcojlcm
- **Languages:** English, Italiano, Español, Deutsch, Français

This repository contains the source code of the version published on the Chrome Web Store. Each release is tagged
with its version number (for example `v1.14`).

## What it does

- **Capture** the visible area, a selection, a single element or the full page, even very long pages (captured in
  stages, with the option to continue where you stopped), web apps that scroll inside inner panels and side menus
  that stay put while the page scrolls. Also after a few seconds, to catch menus that close when you click, or
  **several tabs at once** while you keep working. **Alt+P** (Ctrl+Shift+P on a Mac) captures the full page of the
  tab in front without opening the menu. With **No ads** switched on (off by default), ads are hidden just for the
  moment of the capture, so the article closes up where they were; with the verification tools on, the stamp says so.
- **Open** a PDF (also password-protected) or an image, from your computer or from a tab. The real text of the PDF
  comes along.
- **Annotate:** shapes, arrows, speech bubbles, freehand pen, text, numbered steps, highlighter, eraser, crop. Select
  several marks with a rectangle or Shift+click and move, copy, recolour or delete them together; on the selected mark,
  **«⋯»** opens its options right beside it.
- **Hide data:** blur, pixelate or cover. Text that you hide is also removed from the text layer of the PDF.
- **Search the text** (Ctrl+F) of the open image or of the whole collection, and highlight, cover or circle what you
  find. A name can be covered in the whole collection at once: Picantex says first how many matches it will cover, and at
  the end which images to check by eye. Words inside photos and rotated words are not found.
- **Copy the real text** of a captured area, not a guess from the image: tables keep their columns, code keeps its
  indentation.
- **Collection:** gather captures, PDF pages and images, reorder them, then save a single PDF or print. Images at their
  original size or on A4, Letter or Legal sheets; PDF weight full, light or sized for email. Changes are saved by
  themselves and can always be changed; a line says which site each image comes from, and what you remove stays in the
  trash for one day.
- **Save** as PNG, JPEG or searchable PDF, as separate images or A4, Letter or Legal sheets, copy to the clipboard
  (very large images are reduced so that other programs accept them) or print. Before
  saving you choose what comes out: this image, the whole capture, the whole collection or only the images you tick.
  On a long capture, **Only what you see** saves straight away just the part in view, marks included.
- **Links in PDFs:** the page's links stay clickable in the PDF, email addresses too, and on request a list at the end
  gives every link's text and full address, to read and print. Links under blurs and covers are left out.
- **Save editable** (off by default): the PNG or PDF also carries the original image and the marks, so you can reopen
  it in Picantex and change them. Picantex warns first that under blurs and covers the original stays in the file, and
  offers a password that encrypts it on your computer.
- **Ghost**, for a computer that is not yours: work in Incognito, or erase everything from Picantex in one go. The page
  also says what Picantex cannot erase, such as the browser's history.
- **Side notes:** a notebook in Chrome's side panel. Select some text and press Alt+M: the note quotes it and
  remembers its page. Export the notes as a PDF or as Markdown.
- **Help** in five languages, with a search box at the top.
- **Verification tools** (optional, off by default): the SHA-256 fingerprint of every file you save, a stamp with the
  page address and the date and time of capture, and a page that checks whether a file still matches its fingerprint.

## Privacy

Picantex works entirely in your browser. It has no account, no ads and no analytics, and it does not connect to any
service, its own or anyone else's. The only network request is one you ask for: downloading again, from the same
site, a PDF or an image opened in a tab. It sees a page only when you call it, and only that tab; access to all sites
is optional and Chrome asks for it only if you capture several tabs at once; the help has a box to remove it. It talks
to one other extension only, Jumpy by DigitalBanzai: when Jumpy asks whether Picantex is installed, it answers just
"yes" and its version number.

Captures outside the collection are deleted after 24 hours, the first time you use Picantex or open Chrome again; the
collection stays until you empty it, and what you remove from it stays in the trash for one day. Side notes are kept
in Chrome's memory until you quit Chrome; during an update of Picantex they are briefly copied to the disk so that they
are not lost. With the verification tools off, the files you save do not reveal
where they come from. The PDF reader runs in a sandboxed page that cannot connect to the internet. The privacy policy
is at https://picantex.app/privacy.html.

## Install

- **From the Chrome Web Store** (recommended): see the link above. It also works in other Chromium-based browsers
  such as Edge, Brave, Opera and Vivaldi.
- **From this repository:** download or clone it, open `chrome://extensions`, turn on *Developer mode*, choose
  *Load unpacked* and select the folder. There is no build step: the files are used as they are.

## Third-party code

`vendor/pdfjs/` contains [PDF.js](https://github.com/mozilla/pdf.js) by Mozilla, version 6.4.299 (legacy build of the
official `pdfjs-dist` package, files `pdf.min.mjs` and `pdf.worker.min.mjs`), released under the Apache License 2.0:
see `vendor/pdfjs/LICENSE`. Its source code is available from the PDF.js repository.

## How it was made

Picantex is designed by Radu GT (DigitalBanzai) and developed with the help of artificial intelligence models. Every
feature is designed, reviewed and tested before it is released. Comments in the code are mostly in Italian.

## Support and contributions

- **Questions or problems:** open a ticket at https://picantex.app/ticket/ (no account or email needed), or open an
  issue here.
- **Code contributions:** please read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## License

Copyright (C) 2026 Radu GT (DigitalBanzai)

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.

You should have received a copy of the GNU General Public License along with this program (the `LICENSE` file). If
not, see https://www.gnu.org/licenses/.

---

## In italiano

Picantex è un'estensione per Chrome che cattura pagine web, apre PDF e immagini, le annota, nasconde i dati e salva
in PDF ricercabile, tenendo tutto sul tuo computer: niente account, niente pubblicità, niente statistiche. Riunisce
più catture in una raccolta, prende note a margine nel pannello laterale e, se vuoi, verifica i file con impronta e
timbro. Questo repository contiene il codice della versione pubblicata sul Chrome Web Store, sotto licenza GNU GPL
versione 3 o successiva. Picantex è progettato da Radu GT (DigitalBanzai) e sviluppato con l'aiuto di modelli di
intelligenza artificiale. Per domande o problemi: https://picantex.app/ticket/.
