# Shuffle With

A Spicetify extension that shuffles several playlists at once into one truly random queue.

Project page, docs and issues: https://github.com/Todt40/Spicetify-Shuffle-With

## Install

Prerequisite: [Spicetify](https://spicetify.app/docs/getting-started) is installed and `spicetify apply` works.

- **Windows:** double-click `install.cmd`
- **Linux / macOS:** `sh install.sh`

Both copy `shuffle-with.js` into Spicetify's Extensions folder, enable it and run `spicetify apply`.
After that you can delete this folder.

**Manual install:** copy `shuffle-with.js` to `%appdata%\spicetify\Extensions\` (Windows) or
`~/.config/spicetify/Extensions/` (Linux/macOS), then run:

```
spicetify config extensions shuffle-with.js
spicetify apply
```

## Use

Right-click a playlist → **Shuffle with…** → tick more playlists → **Shuffle**.

## Update

Download the new release and run the installer again. It overwrites the old version.

## Uninstall

```
spicetify config extensions shuffle-with.js-
spicetify apply
```

## After a Spotify update

If the client looks vanilla again (no extensions at all), Spotify removed Spicetify. Run:

```
spicetify backup apply
```
