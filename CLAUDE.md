# shuffle-with (Spicetify extension)

Custom Spicetify extension: right-click a playlist -> "Shuffle with…" -> modal with checkboxes for more playlists -> the tracks of all selected playlists are shuffled (Fisher-Yates) and replace the queue.

**Everything is in English:** code, comments, UI strings, docs, commit messages.

## Files
- `src/shuffle-with.js`: the whole extension, vanilla JS, one file, no build step.
- `test/shuffle-with.test.js`: `node:test` suite. Loads the extension in a `vm` context with a fake `Spicetify`/DOM and can break individual internals (`load({ break: [...] })`) to test the fallbacks.
- `scripts/install.cmd` (double-click wrapper) / `install.ps1` / `install.sh`: copy the extension, register it, run `spicetify apply`. They look for `shuffle-with.js` next to themselves first (release zip), then in `../src/` (repo).
- `scripts/build-release.sh` + `release/README.md`: build `dist/shuffle-with-v<version>.zip` (extension, installers, LICENSE, short README). `release.yml` runs it on tags `v*` and publishes a GitHub release.
- `scripts/upstream-api.sh` + `upstream/shuffle-plus.api.txt`: API surface of the official Shuffle+ and its snapshot.
- `.github/workflows/check.yml` (syntax + tests), `.github/workflows/upstream-watch.yml` (weekly diff against Shuffle+, opens an issue labelled `upstream-change`), `.github/workflows/release.yml` (tag -> zip -> GitHub release).
- `manifest.json`: Spicetify Marketplace metadata (`main` points to `src/shuffle-with.js`, `preview` to `assets/preview.png`: the real dialog rendered with demo playlists, never real ones). The Marketplace finds the repo by the topic `spicetify-extensions`.

## Branches: never commit to `main` directly
The Spicetify Marketplace serves `src/shuffle-with.js`, `README.md`, `manifest.json` and `assets/preview.png` straight from `main`, so **every push to `main` ships to all users**, without a release.
- It is not instant: the extension is loaded through jsDelivr (`cdn.jsdelivr.net/gh/Todt40/Spicetify-Shuffle-With@main/...`), which caches branch files for up to 12 hours (`s-maxage=43200`, measured 2026-12-31). A broken push, and the fix for it, can therefore reach users hours later.
- Every change or fix, however small, gets its own branch (`fix/...`, `feature/...`, `docs/...`) and a pull request.
- Merge only when the `check` workflow is green, changes to the extension were tested in the real Spotify client, and the user agreed to the merge.
- Version bumps go through the branch too; tag the merge commit on `main` afterwards.

## Commands
```
npm run check          # node --check
npm test               # node --test test/
npm run install:win    # or install:unix; rerun after every change
npm run upstream       # refresh the Shuffle+ snapshot
npm run build          # release zip into dist/
```
- Release: bump `// VERSION:` in `src/shuffle-with.js` **and** `package.json` (the build fails on mismatch) in a branch, merge the PR, then on the updated `main`: `git tag vX.Y.Z && git push origin vX.Y.Z`.
- Debugging: `spicetify enable-devtools`, then Ctrl+Shift+I in the client. Logs are prefixed `[shuffle-with]`. `shuffleWith.strategies()` in the console shows the strategy each step used last. Every shuffle logs `context: A -> B` and `playing <uri> (ours|NOT ours), context <uri>`.

## Architecture: strategies (self-healing)
Each step (`library`, `tracks`, `queue`) has an ordered array of `{ name, run }` strategies run through `runStrategies(task, strategies, ...args)`: always in that order, the first one that does not throw wins. Nothing is persisted (an earlier version stored the winner in `localStorage` and got stuck on a fallback after one false failure; the startup code deletes those old keys).
- A strategy must **throw** when its API is missing or the response has an unexpected shape (use `need(...)`); never return garbage.
- A failing strategy must be **side-effect free**. Queue strategies therefore only fill the queue and `waitForQueue(uris)` until Spotify shows `uris[0]` as upcoming (`_queueState.nextUp/queued`, `Spicetify.Queue`); they never skip. If the queue can't be read at all, verification is skipped.
- `playTracks(uris, context)` with `context = { uri, tracks: Set }` of the right-clicked playlist:
  1. `playInContext` (preferred): move the first mix track that belongs to the context to the front, `PlayerAPI.play({ uri: context.uri }, {}, { skipTo: { uri } })`, wait until that track plays, then fill the queue with the rest. No skip. The playlist is then the genuine context, which is what makes Spotify highlight it.
  2. `playViaQueue` (fallback, also when no context track is in the mix): fill queue -> `setPlayingContext` (relabel) -> refill if that replaced the queue -> `Player.next()` -> one correction skip if it landed on a foreign track while ours is still upcoming.
- `waitForQueue` distinguishes an **empty** queue (readable, fail) from an **unreadable** one (internals moved, skip the check): `queueReadable()` = any of the upcoming lists is an array.
- Measured on Spotify 1.3.12: `setQueue` returns `{ error: 0 }` but is applied **asynchronously**; skipping immediately plays the old next track. `_queue.queueRevision` is a `BigInt` (don't `JSON.stringify` it).
- After the Spotify update of 2026-12-11, `setQueue` right after `playInContext` returned `{ error: 3 }` (most likely an outdated `queueRevision`). The strategy re-reads the revision and retries up to 3 times; a rejected `setQueue` changes nothing, so this stays side-effect free.
- Order: what Shuffle+ uses -> older `sp://` Cosmos endpoints -> public Web API via `CosmosAsync` (`https://api.spotify.com/v1/...`).
- When Spotify breaks something: add the new way as the **first** strategy, keep the old ones, add a test with `break: [...]`.

## Leftover cleanup
Measured on 1.3.12, also affects Shuffle+: after a shuffle, starting another playlist does NOT drop the mix. Spotify carries the remaining mix entries over as queued entries (`contextTrack.metadata.is_queued === "true"`, new `q…` uids), labels them "Next from: <new playlist>", and never loads the new playlist's own tracks. `setQueue([])` and replaying the context do not help.
- Verified fix: `PlayerAPI.removeFromQueue([{ uri, uid }])` with exactly those entries; Spotify then loads the new playlist.
- `armCleanup(uris, before)` after every shuffle; a `songchange` listener waits 600 ms, and if the context changed or a non-mix track plays (that isn't `before`, i.e. the previous button) it removes entries from `_queue._queue.nextTracks` that are **ours AND flagged queued**. Strategies: `PlayerAPI.removeFromQueue` -> `Spicetify.removeFromQueue` -> `clearQueue` (only if everything queued is ours).
- Measured after the Spotify update of 2026-12-11: Spotify only exposes part of a long queue in `nextTracks`. Removing 80 entries left 20 more of ours with new uids. `removeInRounds` therefore re-reads and removes again while each round makes progress; every removal strategy works on the entries left NOW, never on a list read earlier.
- Each cleanup run works on the `leftovers` object it started with (passed as `armed` through `ourQueuedEntries`, `removeInRounds` and the removal strategies) and stops once a new shuffle replaced it (`superseded(armed)`); it only disarms if nothing newer is armed. Otherwise an old run could clear a newer mix's tracking and markers, or remove its addToQueue entries (CodeRabbit found the same race in the Shuffle+ PR).
- `PlayerAPI.getState().sessionId` tells a queued song from a new start (measured on 1.3.14): every `play` starts a new session, even for the same playlist; skips and queued songs keep it. A foreign track in the same session while the mix is still upcoming does not end the mix. Without this the first queued song disarmed the cleanup for good.
- Measured on 1.3.14: Spotify flags the mix as `is_queued: "true"` (with `q…` uids) while it still plays, so the flag alone does not mean "leftover".
- Never touch unflagged entries (real tracks of the new playlist, even if they were in the mix) or the user's own queued tracks.

## Performance (measured 2026-12-11, 1721-track mix)
- The modal prefetches tracks: the right-clicked playlist when it opens, every other one when ticked (`loadTracks` cache per modal; a failed prefetch gets one fresh try on Shuffle). Tracks were ready 2-250 ms after the click.
- The modal closes via `onStarted` as soon as the music plays (playlist started after 0.3-1.5 s); Spotify needs another 1.2-4.5 s to show a big queue, which is still verified in the background.
- setQueue error 3 is retried as soon as `queueRevision` changes (at most 300 ms).
- Cleanup: Spotify flags leftovers in steps (3, then 80), so cleanup waits until the count is stable (`waitUntilStable`). A round counts as progress when the sent uids are gone OR the entries changed; rounds are bounded by the mix size. About 1 s for 100 leftovers (2 rounds), almost all Spotify time.

## Sidebar markers
Only one playlist can be Spotify's playing context. After a shuffle, `markMixed(uris)` adds a `.sw-mixed-mark` shuffle icon to the sidebar title of every other mixed playlist. Title lookup is an ordered selector list (`[id="listrow-title-<uri>"]` for Your Library 1.2+, then older/generic `a[href="/playlist/<id>"]`), re-applied by a debounced `MutationObserver` because the sidebar is a virtualized React list. `clearMarks()` runs when the cleanup detects the user left the mix, in `disarmCleanup()`, and before a new shuffle. Every DOM step goes through `quietly()`: it must never throw into the shuffle. Not yet verified in the real client; `shuffleWith.marked()` shows the marked URIs.

## APIs used
- `Spicetify.ContextMenu.Item(name, onClick, shouldAdd, icon).register()`: only when all selected URIs are playlists (`URI.Type.PLAYLIST` / `PLAYLIST_V2`).
- `Platform.RootlistAPI.getContents()`: library; folders (`type: "folder"`, `items`) resolved recursively.
- `Platform.PlaylistAPI.getContents(uri, { limit: 9999999 })`: without `limit` only the first page is returned. Filter `isPlayable === false` and `spotify:local`.
- `Spicetify.PopupModal.display({ title, content, isLarge })` / `.hide()`: modal, content as a DOM element.
- Queue like the bundled `shuffle+.js`: `PlayerAPI._queue._client.setQueue({ nextTracks, prevTracks, queueRevision })` with a trailing `spotify:delimiter`, then `Spicetify.Player.next()`.
- Playing context: Spotify has only ONE, so it is the right-clicked playlist (or the first ticked one if that was unticked). Measured on 1.3.12: `PlayerAPI.updateContext` (what Shuffle+ uses) is **ignored**, the context snaps back after `next()`. That is why `playInContext` really starts the playlist. `setPlayingContext` (updateContext) is only kept in the fallback, swallows errors and must never break playback.

## Notes
- Shuffle+ is LGPL-2.1, this repo is MIT: take approaches from it, don't copy code. The only excerpt is `upstream/shuffle-plus.api.txt`, attributed in `upstream/README.md`.
- The upstream watch must stay passive: read the public file, report only in this repo. Never open issues/PRs or comment on spicetify/cli automatically.
- At startup only wait for `window.Spicetify` (not the bare `Spicetify`, that throws a ReferenceError) with `ContextMenu`, `PopupModal`, `URI`, `Platform`. Everything else is probed by the strategies.
- Styling via Spotify CSS variables (`--spice-text`, `--spice-button`, `--spice-main-elevated`, `--spice-highlight`) so themes apply.
- UI strings are English; the menu entry is "Shuffle with…".

## TODO / ideas
See "TODO & ideas" in README.md (weighting, more sources). The Shuffle+ leftover fix (spicetify/cli#4093) was closed without merging on 2026-12-30; Spicetify 2.47.0 then reworked Shuffle+ itself. There is no local fork anymore. An upstream PR to spicetify/cli is opened by the user by hand, never automatically.
