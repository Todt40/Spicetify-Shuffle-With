# shuffle-with (Spicetify-Extension)

Eigene Spicetify-Extension: Rechtsklick auf eine Playlist -> "Shuffle with…" -> Modal mit Checkboxen für weitere Playlists -> Tracks aller ausgewählten Playlists werden gemischt (Fisher-Yates) und ersetzen die Warteschlange.

## Dateien
- `shuffle-with.js`: die komplette Extension, Vanilla JS, eine Datei, kein Build-Schritt.

## Installation / Testen
```
# Windows: %appdata%\spicetify\Extensions\   Linux/macOS: ~/.config/spicetify/Extensions/
spicetify config extensions shuffle-with.js
spicetify apply
```
- Nach jeder Änderung: Datei neu kopieren, dann `spicetify apply`.
- Debugging: `spicetify enable-devtools`, danach Strg+Shift+I im Client. Logs haben das Präfix `[shuffle-with]`.
- Lokal ohne Spotify geht nur der Syntax-Check: `node --check shuffle-with.js`.

## Verwendete APIs
- `Spicetify.ContextMenu.Item(name, onClick, shouldAdd, icon).register()`: Menüeintrag, nur wenn alle markierten URIs Playlists sind (`URI.Type.PLAYLIST` / `PLAYLIST_V2`).
- `Spicetify.Platform.RootlistAPI.getContents()`: Bibliothek; Ordner (`type: "folder"`, `items`) rekursiv auflösen.
- `Spicetify.Platform.PlaylistAPI.getContents(uri)`: Tracks einer Playlist; `isPlayable === false` und `spotify:local` herausfiltern.
- `Spicetify.PopupModal.display({ title, content, isLarge })` / `.hide()`: Modal, Inhalt als DOM-Element.
- Warteschlange ersetzen wie in der mitgelieferten `shuffle+.js`: `PlayerAPI._queue._client.setQueue(...)`, danach `Spicetify.Player.next()`. Fallback: `PlayerAPI.clearQueue()` + `Spicetify.addToQueue([{ uri }])`.

## Hinweise
- `Spicetify.Platform.*` ist intern und kann sich mit Spotify-Updates ändern. Bei Fehlern zuerst die aktuelle `Extensions/shuffle+.js` im spicetify/cli-Repo als Referenz ansehen.
- Beim Start auf `Spicetify.ContextMenu`, `PopupModal` und die `Platform`-APIs warten (Polling mit `setTimeout`).
- Styling über Spotify-CSS-Variablen (`--spice-text`, `--spice-button`, `--spice-main-elevated`, `--spice-highlight`), damit Themes mitziehen.
- UI-Texte im Modal sind auf Deutsch, der Menüeintrag heißt "Shuffle with…".

## Ideen
- Gewichtung pro Playlist, damit kleine Playlists in der Mischung nicht untergehen.
