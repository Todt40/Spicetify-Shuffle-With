# 🔀 Shuffle With

[![check](https://github.com/Todt40/Spicetify-Shuffle-With/actions/workflows/check.yml/badge.svg)](https://github.com/Todt40/Spicetify-Shuffle-With/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

> A [Spicetify](https://spicetify.app) extension that shuffles **several playlists at once** into one truly random queue, and fixes itself when Spotify changes its internals.

Spotify can only shuffle one playlist at a time. *Shuffle With* adds an entry to the right-click menu that lets you combine any number of playlists from your library. All tracks are thrown together, shuffled with Fisher-Yates and replace your current queue.

<img src="https://raw.githubusercontent.com/Todt40/Spicetify-Shuffle-With/main/assets/preview.png" alt="The Shuffle with… dialog with three of five demo playlists ticked" width="420">

## ✨ Features

- **Right-click → "Shuffle with…"** on one or more selected playlists
- **Picker dialog** with every playlist in your library, including (nested) folders
- **Search** by playlist or folder name
- **True randomness** via Fisher-Yates, no "smart shuffle" bias
- **Remove duplicates** (optional, on by default)
- Works with **other people's playlists** that aren't saved in your library
- Local files and unavailable tracks are skipped automatically
- **Cleans up after itself:** start another playlist and the rest of the mix disappears from the queue (Spotify would otherwise keep it). Tracks you queued yourself stay
- Follows your **theme** through Spicetify's CSS variables
- **Self-healing:** survives most Spotify updates without you touching anything (see below)

## 🩹 Self-healing

Spicetify extensions rely on Spotify's *internal* APIs, which change without notice. Instead of a single code path, Shuffle With keeps an ordered list of strategies for every step:

| Step | 1st: preferred internal API | 2nd: older internal endpoint | 3rd: public Web API |
|---|---|---|---|
| Load library | `Platform.RootlistAPI` | `sp://core-playlist/v1/rootlist` | `/v1/me/playlists` (no folders) |
| Load tracks | `Platform.PlaylistAPI` | `sp://core-playlist/v1/playlist/…/rows` | `/v1/playlists/{id}/tracks` |
| Replace queue | `PlayerAPI._queue._client.setQueue` | `PlayerAPI.addToQueue` | `Spicetify.addToQueue` |

- They always run in that order and the **first one that works wins**. Nothing is remembered, so a one-off hiccup never pins you to a worse fallback.
- Filling the queue is **verified before anything happens to playback**: the extension waits until Spotify actually shows the new queue and only then skips once. If Spotify silently ignores a call, the next strategy takes over and your playback stays untouched.
- The right-clicked playlist is **really started** (at one of its tracks from the mix) and the rest of the mix replaces everything after it, so Spotify shows it as playing. Spotify only supports one playing context, so with several playlists the right-clicked one is shown. If starting it fails, the extension falls back to filling the queue and skipping into it.
- A weekly **[upstream watch](.github/workflows/upstream-watch.yml)** compares the API calls of the official [Shuffle+](https://github.com/spicetify/cli/blob/main/Extensions/shuffle%2B.js) extension, which the Spicetify team fixes after each breaking Spotify release, with a [snapshot](upstream/shuffle-plus.api.txt). When they change, an issue with the diff opens here automatically.

**What it can't fix:** when a Spotify update removes Spicetify itself (the client looks vanilla again, no extensions at all), reapply Spicetify:

```sh
spicetify backup apply
```

## 📦 Installation

Prerequisite: [Spicetify](https://spicetify.app/docs/getting-started) is installed and `spicetify apply` works.

### From the Marketplace

Open **Marketplace** in Spotify, go to **Extensions**, search for *Shuffle With* and install it. If you installed it manually before, [uninstall](#uninstall) that copy first, otherwise it runs twice.

### From a release

1. Download `shuffle-with-vX.Y.Z.zip` from the [latest release](https://github.com/Todt40/Spicetify-Shuffle-With/releases/latest) and unzip it.
2. **Windows:** double-click `install.cmd`. **Linux / macOS:** `sh install.sh`
3. Done. You can delete the unzipped folder afterwards.

The installer copies `shuffle-with.js` into Spicetify's Extensions folder, enables it and runs `spicetify apply`. To update, download the new release and run it again.

### From the repository

```sh
npm run install:win        # Windows
npm run install:unix       # Linux / macOS
```

### Manually

1. Copy `src/shuffle-with.js` into the Extensions folder:
   - Windows: `%appdata%\spicetify\Extensions\`
   - Linux/macOS: `~/.config/spicetify/Extensions/`
2. Enable and apply:
   ```sh
   spicetify config extensions shuffle-with.js
   spicetify apply
   ```

### Uninstall

```sh
spicetify config extensions shuffle-with.js-
spicetify apply
```

## 🎧 Usage

1. Right-click a playlist (or several selected ones) → **Shuffle with…**
2. The playlist you clicked is already ticked and listed first. Tick any others.
3. Hit **Shuffle**. The queue is replaced and playback starts.

## 🔍 Troubleshooting

Enable DevTools with `spicetify enable-devtools`, then press `Ctrl+Shift+I` in the client. All logs are prefixed with `[shuffle-with]`. In the console:

```js
shuffleWith.strategies()  // which strategy each step used last
```

If a step reports *"all strategies broke"*, please [open an issue](https://github.com/Todt40/Spicetify-Shuffle-With/issues) with the console output.

## 🗂️ Project structure

```
spicetify-shuffle-with/
├── src/
│   └── shuffle-with.js           # the whole extension (vanilla JS, no build step)
├── test/
│   └── shuffle-with.test.js      # runs the extension against a fake Spicetify, incl. broken APIs
├── scripts/
│   ├── install.cmd / .ps1 / .sh  # installers (Windows double-click / PowerShell / Linux, macOS)
│   ├── build-release.sh          # builds the release zip into dist/
│   └── upstream-api.sh           # extracts the API surface of Shuffle+
├── release/
│   └── README.md                 # short install guide that ships inside the zip
├── upstream/
│   └── shuffle-plus.api.txt      # snapshot the upstream watch compares against
├── .github/workflows/
│   ├── check.yml                 # CI: syntax check + tests
│   ├── release.yml               # tag v* -> builds the zip and publishes a GitHub release
│   └── upstream-watch.yml        # weekly: opens an issue when Shuffle+ changes
├── assets/
│   └── preview.png               # Marketplace preview (the real dialog with demo playlists)
├── manifest.json                 # Spicetify Marketplace metadata
└── package.json                  # npm scripts only, no dependencies
```

## 🛠️ Development

```sh
npm run check          # syntax check
npm test               # tests, no Spotify needed (Node 20+)
npm run install:win    # after every change: copy + spicetify apply
npm run build          # build the release zip locally (dist/)
```

### Releasing

1. Bump the version in **both** `src/shuffle-with.js` (`// VERSION:`) and `package.json`.
2. Commit, then tag and push:
   ```sh
   git tag v2.1.0
   git push origin v2.1.0
   ```
3. The [release workflow](.github/workflows/release.yml) runs the tests, builds the zip and publishes the release with generated notes. It refuses to release if the tag and the versions don't match.

**When the upstream watch opens an issue:** look at the diff, add the new way as the *first* strategy in `src/shuffle-with.js` (keep the old ones as fallbacks), add a test case, then refresh the snapshot with `npm run upstream` and close the issue.

## 📝 TODO & ideas

### TODO

- [x] **Show every mixed playlist as playing.** Spotify only supports one playing context, so the right-clicked playlist gets Spotify's own highlight and the other mixed playlists get a small shuffle icon next to their name in the sidebar. It disappears when you start something else or shuffle again. If Spotify changes its sidebar, the icon simply doesn't show; the shuffle keeps working.
- [x] **Contribute the leftover fix to Shuffle+.** Shuffle+ left the rest of its shuffle in the queue when you started another playlist (Spotify 1.3.12). The [pull request](https://github.com/spicetify/cli/pull/4093) was closed without being merged; Spicetify 2.47.0 then reworked Shuffle+ itself.

### Ideas

- Weighting per playlist, so small playlists don't get drowned out in the mix
- Liked Songs and albums as additional sources

## 📄 License

[MIT](LICENSE). Credit to the Spicetify team: the queue-replacement approach follows their official [Shuffle+](https://github.com/spicetify/cli/blob/main/Extensions/shuffle%2B.js) extension (LGPL-2.1). The extension itself contains no code from it. The only excerpt is the reference snapshot in [`upstream/`](upstream/README.md), which keeps its original license.

The upstream watch only reads that one public file once a week and reports to *this* repository. It never opens issues or pull requests anywhere else.
