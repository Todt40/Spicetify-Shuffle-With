// NAME: Shuffle With
// AUTHOR: Timo
// DESCRIPTION: Rechtsklick auf eine Playlist -> "Shuffle with…" -> weitere Playlists wählen -> gemischte Warteschlange.

(async function shuffleWith() {
  // Warten, bis Spicetify und die benötigten internen APIs geladen sind
  if (
    !Spicetify?.ContextMenu ||
    !Spicetify?.PopupModal ||
    !Spicetify?.Platform?.RootlistAPI ||
    !Spicetify?.Platform?.PlaylistAPI ||
    !Spicetify?.Platform?.PlayerAPI
  ) {
    setTimeout(shuffleWith, 300);
    return;
  }

  const { URI } = Spicetify;

  const isPlaylist = (uri) => {
    const type = URI.fromString(uri).type;
    return type === URI.Type.PLAYLIST || type === URI.Type.PLAYLIST_V2;
  };

  // ---------- Daten holen ----------

  // Alle Playlists aus der Bibliothek, Ordner rekursiv aufgelöst
  async function getLibraryPlaylists() {
    const root = await Spicetify.Platform.RootlistAPI.getContents();
    const result = [];
    const walk = (items, folderPath) => {
      for (const item of items) {
        if (item.type === "playlist") {
          result.push({ uri: item.uri, name: item.name, folder: folderPath });
        } else if (item.type === "folder" && item.items) {
          walk(item.items, folderPath ? `${folderPath} / ${item.name}` : item.name);
        }
      }
    };
    walk(root.items, "");
    return result;
  }

  async function getPlaylistTrackUris(uri) {
    const res = await Spicetify.Platform.PlaylistAPI.getContents(uri);
    return res.items
      .filter((t) => t.isPlayable !== false && t.uri && !t.uri.startsWith("spotify:local"))
      .map((t) => t.uri);
  }

  // ---------- Mischen & Abspielen ----------

  function fisherYates(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  async function playTracks(uris) {
    if (uris.length === 0) throw new Error("Keine abspielbaren Tracks gefunden");
    if (uris.length === 1) return Spicetify.Player.playUri(uris[0]);

    const api = Spicetify.Platform.PlayerAPI;
    try {
      // Gleicher Weg wie die mitgelieferte Shuffle+-Extension:
      // Die Warteschlange wird direkt ersetzt, das ist schnell auch bei vielen Tracks.
      const { _queue, _client } = api._queue;
      const { prevTracks, queueRevision } = _queue;
      const nextTracks = [...uris, "spotify:delimiter"].map((uri) => ({
        contextTrack: { uri, uid: "", metadata: { is_queued: "false" } },
        removed: [],
        blocked: [],
        provider: "context",
      }));
      _client.setQueue({ nextTracks, prevTracks, queueRevision });
      Spicetify.Player.next();
    } catch (e) {
      // Fallback über die öffentliche Spicetify-API (langsamer bei großen Listen)
      console.warn("[shuffle-with] setQueue fehlgeschlagen, nutze Fallback", e);
      await api.clearQueue();
      await Spicetify.addToQueue(uris.map((uri) => ({ uri })));
      Spicetify.Player.next();
    }
  }

  async function shuffleAndPlay(playlistUris, dedupe) {
    Spicetify.showNotification(`Lade ${playlistUris.length} Playlists…`);
    const lists = await Promise.all(playlistUris.map(getPlaylistTrackUris));
    let tracks = lists.flat();
    if (dedupe) tracks = [...new Set(tracks)];
    await playTracks(fisherYates(tracks));
    Spicetify.showNotification(`${tracks.length} Tracks aus ${playlistUris.length} Playlists gemischt`);
  }

  // ---------- Modal ----------

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    for (const c of children) node.append(c);
    return node;
  }

  async function openModal(preselected) {
    const playlists = await getLibraryPlaylists();
    const selected = new Set(preselected);

    const style = el("style", {
      textContent: `
        .sw-wrap { display:flex; flex-direction:column; gap:12px; }
        .sw-search { width:100%; padding:8px 12px; border-radius:4px; border:none;
          background:var(--spice-main-elevated, #2a2a2a); color:var(--spice-text, #fff); }
        .sw-list { max-height:50vh; overflow-y:auto; display:flex; flex-direction:column; gap:2px; }
        .sw-row { display:flex; align-items:center; gap:10px; padding:6px 8px; border-radius:4px; cursor:pointer; }
        .sw-row:hover { background:var(--spice-highlight, rgba(255,255,255,.1)); }
        .sw-folder { opacity:.6; font-size:12px; margin-left:auto; }
        .sw-footer { display:flex; align-items:center; gap:12px; justify-content:space-between; }
        .sw-btn { padding:8px 24px; border-radius:500px; border:none; font-weight:700; cursor:pointer;
          background:var(--spice-button, #1db954); color:var(--spice-main, #000); }
        .sw-btn:disabled { opacity:.5; cursor:default; }
      `,
    });

    const search = el("input", { className: "sw-search", placeholder: "Playlists durchsuchen…" });
    const list = el("div", { className: "sw-list" });
    const dedupe = el("input", { type: "checkbox", checked: true });
    const button = el("button", { className: "sw-btn" });

    const updateButton = () => {
      button.textContent = `Mischen (${selected.size})`;
      button.disabled = selected.size < 1;
    };

    const render = () => {
      const q = search.value.toLowerCase();
      list.replaceChildren(
        ...playlists
          .filter((p) => p.name.toLowerCase().includes(q) || p.folder.toLowerCase().includes(q))
          .map((p) => {
            const cb = el("input", { type: "checkbox", checked: selected.has(p.uri) });
            cb.addEventListener("change", () => {
              cb.checked ? selected.add(p.uri) : selected.delete(p.uri);
              updateButton();
            });
            return el("label", { className: "sw-row" }, cb, el("span", { textContent: p.name }),
              el("span", { className: "sw-folder", textContent: p.folder }));
          })
      );
    };

    search.addEventListener("input", render);
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await shuffleAndPlay([...selected], dedupe.checked);
        Spicetify.PopupModal.hide();
      } catch (e) {
        console.error("[shuffle-with]", e);
        Spicetify.showNotification(`Fehler: ${e.message ?? e}`, true);
        updateButton();
      }
    });

    render();
    updateButton();

    const content = el("div", { className: "sw-wrap" },
      style, search, list,
      el("div", { className: "sw-footer" },
        el("label", {}, dedupe, " Duplikate entfernen"),
        button));

    Spicetify.PopupModal.display({ title: "Shuffle with…", content, isLarge: true });
    search.focus();
  }

  // ---------- Kontextmenü ----------

  new Spicetify.ContextMenu.Item(
    "Shuffle with…",
    (uris) => openModal(uris), // markierte Playlist(s) sind vorausgewählt
    (uris) => uris.length > 0 && uris.every(isPlaylist),
    "shuffle"
  ).register();
})();
