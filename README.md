# 🔀 Shuffle With

[![check](https://github.com/Todt40/Spicetify-Shuffle-With/actions/workflows/check.yml/badge.svg)](https://github.com/Todt40/Spicetify-Shuffle-With/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

> A [Spicetify](https://spicetify.app) extension that shuffles **several playlists at once** into one truly random queue, and fixes itself when Spotify changes its internals.

Spotify can only shuffle one playlist at a time. *Shuffle With* adds an entry to the right-click menu that lets you combine any number of playlists from your library. All tracks are thrown together, shuffled with Fisher-Yates and replace your current queue.

## ✨ Features

- **Right-click → "Shuffle with…"** on one or more selected playlists
- **Picker dialog** with every playlist in your library, including (nested) folders
- **Search** by playlist or folder name
- **True randomness** via Fisher-Yates, no "smart shuffle" bias
- **Remove duplicates** (optional, on by default)
- Works with **other people's playlists** that aren't saved in your library
- Local files and unavailable tracks are skipped automatically
- Follows your **theme** through Spicetify's CSS variables
- **Self-healing:** survives most Spotify updates without you touching anything (see below)

## 🩹 Self-healing

Spicetify extensions rely on Spotify's *internal* APIs, which change without notice. Instead of a single code path, Shuffle With keeps an ordered list of strategies for every step:

| Step | 1st: what Shuffle+ uses | 2nd: older internal endpoint | 3rd: public Web API |
|---|---|---|---|
| Load library | `Platform.RootlistAPI` | `sp://core-playlist/v1/rootlist` | `/v1/me/playlists` (no folders) |
| Load tracks | `Platform.PlaylistAPI` | `sp://core-playlist/v1/playlist/…/rows` | `/v1/playlists/{id}/tracks` |
| Replace queue | `PlayerAPI._queue._client.setQueue` | `PlayerAPI.addToQueue` | `Spicetify.addToQueue` |

- The **first strategy that works wins** and is remembered (localStorage), so later runs go straight to it.
- Replacing the queue is **verified**: if Spotify silently ignores the call, the next strategy takes over.
- A weekly **[upstream watch](.github/workflows/upstream-watch.yml)** compares the API calls of the official [Shuffle+](https://github.com/spicetify/cli/blob/main/Extensions/shuffle%2B.js) extension, which the Spicetify team fixes after each breaking Spotify release, with a [snapshot](upstream/shuffle-plus.api.txt). When they change, an issue with the diff opens here automatically.

**What it can't fix:** when a Spotify update removes Spicetify itself (the client looks vanilla again, no extensions at all), reapply Spicetify:

```sh
spicetify backup apply
```

## 📦 Installation

Prerequisite: [Spicetify](https://spicetify.app/docs/getting-started) is installed and `spicetify apply` works.

### With the script (recommended)

```powershell
# Windows
npm run install:win        # or: pwsh scripts/install.ps1
```

```sh
# Linux / macOS
npm run install:unix       # or: sh scripts/install.sh
```

The script copies `src/shuffle-with.js` into Spicetify's Extensions folder, registers the extension and runs `spicetify apply`.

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
shuffleWith.strategies()  // which strategy each step currently uses
shuffleWith.reset()       // forget them and probe again from the top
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
│   ├── install.ps1 / install.sh  # install on Windows / Linux / macOS
│   └── upstream-api.sh           # extracts the API surface of Shuffle+
├── upstream/
│   └── shuffle-plus.api.txt      # snapshot the upstream watch compares against
├── .github/workflows/
│   ├── check.yml                 # CI: syntax check + tests
│   └── upstream-watch.yml        # weekly: opens an issue when Shuffle+ changes
├── manifest.json                 # Spicetify Marketplace metadata
└── package.json                  # npm scripts only, no dependencies
```

## 🛠️ Development

```sh
npm run check          # syntax check
npm test               # tests, no Spotify needed (Node 20+)
npm run install:win    # after every change: copy + spicetify apply
```

**When the upstream watch opens an issue:** look at the diff, add the new way as the *first* strategy in `src/shuffle-with.js` (keep the old ones as fallbacks), add a test case, then refresh the snapshot with `npm run upstream` and close the issue.

## 💡 Ideas

- Weighting per playlist, so small playlists don't get drowned out in the mix
- Liked Songs and albums as additional sources

## 📄 License

[MIT](LICENSE). Credit to the Spicetify team: the queue-replacement approach follows their official [Shuffle+](https://github.com/spicetify/cli/blob/main/Extensions/shuffle%2B.js) extension (LGPL-2.1). The extension itself contains no code from it. The only excerpt is the reference snapshot in [`upstream/`](upstream/README.md), which keeps its original license.

The upstream watch only reads that one public file once a week and reports to *this* repository. It never opens issues or pull requests anywhere else.
