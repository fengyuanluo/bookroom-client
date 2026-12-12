<div align="center">
  <img src="./apps/readest-app/src-tauri/icons/icon.png" alt="BookRoom Logo" width="20%" />
  <h1>BookRoom</h1>
  <br>

**BookRoom** is a cross-platform ebook reader and self-hosted library client built with [Next.js](https://github.com/vercel/next.js) and [Tauri v2](https://github.com/tauri-apps/tauri) for macOS, Windows, Linux, Android, iOS, and the Web. It connects to your self-hosted BookRoom server as well as local storage, WebDAV, S3, Google Drive, OneDrive, iCloud, and OPDS catalogs.

[![AGPL License][badge-license]](LICENSE)
[![Latest release][badge-release]][link-gh-releases]
[![Last commit][badge-last-commit]][link-gh-commits]
[![Platforms][badge-platforms]][link-gh-releases]

</div>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#downloads">Downloads</a> •
  <a href="#documentation">Documentation</a> •
  <a href="#building-from-source">Building from Source</a> •
  <a href="#troubleshooting">Troubleshooting</a> •
  <a href="#license">License</a>
</p>

## Features

| **Feature** | **Description** |
| --- | --- |
| **BookRoom Server Integration** | Sign in to your self-hosted BookRoom server, browse and search the full library, organize shelves, manage KOSync/OPDS device keys, and sync progress, highlights, and notes. |
| **Multi-Remote Isolation** | Connect independently to BookRoom, local storage, WebDAV, S3, Google Drive, OneDrive, iCloud, OPDS catalogs (with KOSync), Grimmory, and BookOrbit. |
| **Multi-Format Support** | Supports EPUB, PDF, MOBI, KF8 (AZW3), FB2, CBZ, TXT, HTML, and Markdown (MD). |
| **Scroll / Page View Modes** | Switch between scrolling or paginated reading modes with customizable fonts, layouts, themes, and custom CSS. |
| **Full-Text & Server Search** | Search inside a book, across your local shelf, or directly across your BookRoom server library. |
| **Annotations & Notebook** | Add highlights, bookmarks, and notes, export/import annotations, and generate quote cards. |
| **Dictionary & Vocabulary** | Look up words with built-in sources, Wikipedia, or Yomitan packs, build a vocabulary list, and sync with Anki. |
| **Parallel Read** | Read two books or documents side by side in split-screen view. |
| **Text-to-Speech (TTS)** | Listen with system, offline, or OpenAI-compatible voices, plus locally paired read-along narration. |
| **Nearby BookDrop & Plugins** | Transfer books over your local network via LocalSend and sync with [KOReader][link-koreader] and Calibre plugins. |
| **Accessibility & Focus Aids** | Full keyboard navigation, screen reader support, reading ruler, paragraph mode, and RSVP speed reading. |

## Downloads

Download installers and builds for macOS, Windows, Linux, and Android from [GitHub Releases][link-gh-releases].

For self-hosted Web deployment, run the container image built from the root `Dockerfile` (published to `ghcr.io/<repo>`), or build with `pnpm build-web` and run `pnpm start-web` — Web is a Next.js server build, not a static export. See [BOOKROOM.md](./BOOKROOM.md) for deployment and build details.

## Documentation

- Fork architecture, self-hosting configuration, and release guide: [BOOKROOM.md](./BOOKROOM.md)
- Contributor references: [architecture](./apps/readest-app/docs/architecture.md), [code layout](./apps/readest-app/docs/code-layout.md), and [testing](./apps/readest-app/docs/testing.md)

## Building from Source

To build BookRoom from source, see [BOOKROOM.md](./BOOKROOM.md) and [CONTRIBUTING.md](./CONTRIBUTING.md#getting-started).

## Troubleshooting

### BookRoom Won't Launch on Windows (Missing Edge WebView2 Runtime)

- **Symptom:** Double-clicking `bookroom.exe` opens no window and no process stays running.
- **Cause:** Microsoft Edge WebView2 Runtime is missing or outdated on Windows.
- **Fix:** Download and install the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2), then launch BookRoom again.

### Linux Fails to Launch on Wayland / Niri

Current Linux builds use CEF with an X11 window backend, so Wayland sessions need XWayland.
On Niri, install `xwayland-satellite` 0.7 or later and restart your session so `DISPLAY` is set before launching BookRoom.

## License & Attribution

BookRoom is based on [Readest](https://github.com/readest/readest) © Bilingify LLC.

This software is free software: you can redistribute it and/or modify it under the terms of the [GNU Affero General Public License v3.0](https://www.gnu.org/licenses/agpl-3.0.html) as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. See the [LICENSE](LICENSE) file for details.

The following open-source libraries and frameworks are used in this software:

- [foliate-js](https://github.com/johnfactotum/foliate-js) (MIT)
- [zip.js](https://github.com/gildas-lormeau/zip.js) (BSD-3-Clause)
- [fflate](https://github.com/101arrowz/fflate) (MIT)
- [PDF.js](https://github.com/mozilla/pdf.js) (Apache-2.0)
- [daisyUI](https://github.com/saadeghi/daisyui) (MIT)
- [marked](https://github.com/markedjs/marked) (MIT)
- [Next.js](https://github.com/vercel/next.js) (MIT)
- [React](https://github.com/facebook/react) (MIT)
- [Tauri](https://github.com/tauri-apps/tauri) (MIT)

### Acknowledgments

The Discover, Search, book detail, book source management, rule subscription and replacement rule screens re-create the interface and interaction design of [阅读Sigma (legado-E)](https://github.com/Luoyacheng/legado-E) and its upstream [Legado](https://github.com/gedoor/legado), both licensed under GPL-3.0. Screen structure, menu actions, import/check flows and interface wording follow legado-E; files that port its layouts, configuration or strings name the original source at the top. Thanks to both projects and their contributors.

[badge-license]: https://img.shields.io/badge/license-AGPL--3.0-teal
[badge-release]: https://img.shields.io/github/v/release/fengyuanluo/bookroom-client?color=green
[badge-platforms]: https://img.shields.io/badge/platforms-macOS%2C%20Windows%2C%20Linux%2C%20Android%2C%20iOS%2C%20Web%2C%20PWA-green
[badge-last-commit]: https://img.shields.io/github/last-commit/fengyuanluo/bookroom-client?color=blue
[link-gh-releases]: https://github.com/fengyuanluo/bookroom-client/releases
[link-gh-commits]: https://github.com/fengyuanluo/bookroom-client/commits/main
[link-koreader]: https://github.com/koreader/koreader
