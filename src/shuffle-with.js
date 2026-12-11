// NAME: Shuffle With
// AUTHOR: Todt40
// VERSION: 2.0.0
// DESCRIPTION: Right-click a playlist -> "Shuffle with…" -> pick more playlists -> one truly shuffled queue.

(async function shuffleWith() {
  const LOG = "[shuffle-with]";

  // ---------- Startup ----------
  // Only wait for the bare minimum. Everything else is probed at runtime (see "Strategies"),
  // so a renamed internal API degrades to a fallback instead of breaking the extension.
  // window.Spicetify instead of Spicetify: an undeclared global throws a ReferenceError despite ?.
  const S = window.Spicetify;
  if (!S?.ContextMenu || !S?.PopupModal || !S?.URI || !S?.Platform) {
    shuffleWith.tries = (shuffleWith.tries ?? 0) + 1;
    if (shuffleWith.tries === 400) console.error(LOG, "Spicetify did not load after 2 minutes, still waiting…");
    setTimeout(shuffleWith, 300);
    return;
  }

  const { URI } = S;
  const P = S.Platform;

  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const base62 = (uri) => {
    const u = URI.fromString(uri);
    return u._base62Id ?? u.id;
  };
  const isPlaylist = (uri) => {
    try {
      const type = URI.fromString(uri).type;
      return type === URI.Type.PLAYLIST || type === URI.Type.PLAYLIST_V2;
    } catch {
      return false;
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Follows `next` links of the public Web API (used by the last-resort strategies).
  async function webApiPages(url) {
    const items = [];
    while (url) {
      const res = await S.CosmosAsync.get(url);
      items.push(...(res?.items ?? []));
      url = res?.next;
    }
    return items;
  }

  // ---------- Strategies ----------
  // Every task (load library, load tracks, fill queue) has an ordered list of strategies:
  // the internal API Shuffle+ uses first, then older internal endpoints, then the public Web API.
  // They always run in that order and the first one that works wins. Nothing is remembered:
  // a strategy that failed once (Spotify hiccup) gets its chance again next time. A failing
  // strategy must be cheap and side-effect free, so it only throws, it never skips tracks.

  const lastUsed = {};

  async function runStrategies(task, strategies, ...args) {
    const errors = [];
    for (const s of strategies) {
      try {
        const result = await s.run(...args);
        if (lastUsed[task] !== s.name) console.info(LOG, `${task}: using strategy "${s.name}"`);
        lastUsed[task] = s.name;
        return result;
      } catch (e) {
        errors.push(`${s.name}: ${e?.message ?? e}`);
        console.warn(LOG, `${task}: strategy "${s.name}" failed`, e);
      }
    }
    throw new Error(`${task} failed, all strategies broke (${errors.join(" | ")})`);
  }

  const need = (value, what) => {
    if (!value) throw new Error(`${what} not available`);
    return value;
  };

  // --- Library: [{ uri, name, folder }] ---

  // Shared walker for tree-shaped rootlists (new and old format have different field names).
  function walkRootlist(items) {
    const result = [];
    const walk = (rows, folderPath) => {
      for (const row of rows ?? []) {
        const uri = row.uri ?? row.link;
        if (row.type === "playlist" && uri) {
          result.push({ uri, name: row.name ?? uri, folder: folderPath });
        } else if (row.type === "folder") {
          walk(row.items ?? row.rows, folderPath ? `${folderPath} / ${row.name}` : row.name);
        }
      }
    };
    walk(items, "");
    return result;
  }

  const libraryStrategies = [
    {
      name: "RootlistAPI",
      async run() {
        const res = await need(P.RootlistAPI, "RootlistAPI").getContents();
        if (!Array.isArray(res?.items)) throw new Error("unexpected response shape");
        return walkRootlist(res.items);
      },
    },
    {
      name: "cosmos-rootlist",
      async run() {
        const res = await need(S.CosmosAsync, "CosmosAsync").get("sp://core-playlist/v1/rootlist", {
          policy: { folder: { rows: true, link: true, name: true }, playlist: { link: true, name: true } },
        });
        if (!Array.isArray(res?.rows)) throw new Error("unexpected response shape");
        return walkRootlist(res.rows);
      },
    },
    {
      name: "web-api",
      async run() {
        // No folders here, but it is a stable public API.
        const items = await webApiPages("https://api.spotify.com/v1/me/playlists?limit=50");
        return items.filter(Boolean).map((p) => ({ uri: p.uri, name: p.name ?? p.uri, folder: "" }));
      },
    },
  ];

  const getLibraryPlaylists = () => runStrategies("library", libraryStrategies);

  // --- Tracks of one playlist: [trackUri] (local files and unplayable tracks removed) ---

  const keepTrack = (uri, playable) => uri && playable !== false && !uri.startsWith("spotify:local");

  const trackStrategies = [
    {
      name: "PlaylistAPI",
      async run(uri) {
        // Without an explicit limit getContents only returns the first page.
        const res = await need(P.PlaylistAPI, "PlaylistAPI").getContents(uri, { limit: 9999999 });
        if (!Array.isArray(res?.items)) throw new Error("unexpected response shape");
        return res.items.filter((t) => keepTrack(t.uri, t.isPlayable)).map((t) => t.uri);
      },
    },
    {
      name: "cosmos-playlist",
      async run(uri) {
        const res = await need(S.CosmosAsync, "CosmosAsync").get(`sp://core-playlist/v1/playlist/${uri}/rows`, {
          policy: { link: true, playable: true },
        });
        if (!Array.isArray(res?.rows)) throw new Error("unexpected response shape");
        return res.rows.filter((r) => keepTrack(r.link, r.playable)).map((r) => r.link);
      },
    },
    {
      name: "web-api",
      async run(uri) {
        const items = await webApiPages(
          `https://api.spotify.com/v1/playlists/${base62(uri)}/tracks?limit=100&market=from_token`
        );
        return items
          .map((i) => i?.track ?? i?.item)
          .filter((t) => t && !t.is_local && keepTrack(t.uri, t.is_playable))
          .map((t) => t.uri);
      },
    },
  ];

  const getPlaylistTrackUris = (uri) => runStrategies("tracks", trackStrategies, uri);

  // --- Replace the queue and start playback ---
  // Measured on Spotify 1.3.12: setQueue is applied asynchronously. Skipping right after it plays
  // the OLD next track. So: fill the queue, wait until Spotify shows it, only then skip once.

  const currentTrackUri = () =>
    S.Player?.data?.item?.uri ?? S.Player?.data?.track?.uri ?? P.PlayerAPI?.getState?.()?.item?.uri;

  const firstUri = (list) => list?.[0] && (list[0].uri ?? list[0].contextTrack?.uri);

  // Every place Spotify exposes the upcoming tracks (internal state, Spicetify.Queue).
  function upcomingLists() {
    const st = P.PlayerAPI?._queue?._queueState;
    return [st?.queued, st?.nextUp, S.Queue?.queued, S.Queue?.nextTracks].filter(Array.isArray);
  }
  // The first upcoming track of each of them. Empty list = the queue is readable but empty.
  const upcomingHeads = () => upcomingLists().map(firstUri).filter(Boolean);
  const queueReadable = () => upcomingLists().length > 0;

  async function waitFor(condition, timeoutMs, stepMs = 100) {
    for (let t = 0; t < timeoutMs; t += stepMs) {
      if (condition()) return true;
      await sleep(stepMs);
    }
    return condition();
  }

  // Throws if Spotify can show us the queue but ours did not arrive. If the queue can't be read at
  // all (internals moved), the check itself is broken: trust the call instead of failing it.
  async function waitForQueue(uris) {
    const ok = await waitFor(() => upcomingHeads().includes(uris[0]), 3000);
    if (ok) return;
    if (!queueReadable()) return console.warn(LOG, "cannot read the queue, skipping verification");
    throw new Error(`queue was not applied (upcoming: ${upcomingHeads()[0] ?? "nothing"})`);
  }

  // Marks a playlist as the playing context, so Spotify highlights it (green title, sidebar icon)
  // instead of the previously playing one. Spotify only knows ONE context, so with several
  // playlists we pick the right-clicked one. Cosmetic: a failure must never break playback.
  function setPlayingContext(uri) {
    if (!uri) return;
    try {
      const api = need(P.PlayerAPI, "PlayerAPI");
      need(api.updateContext && api.getState, "PlayerAPI.updateContext");
      const before = api.getState()?.context?.uri;
      api.updateContext(api.getState().sessionId, { uri, url: `context://${uri}` });
      console.info(LOG, `context: ${before} -> ${uri}`);
    } catch (e) {
      console.warn(LOG, "could not set playing context", e);
    }
  }

  // Strategies only FILL the queue and wait until it is visible. They never skip, so a failing
  // one leaves playback untouched and the next one can try cleanly.
  const queueStrategies = [
    {
      // Same low-level path as the official Shuffle+ extension: fast even for thousands of tracks.
      name: "setQueue",
      async run(uris) {
        const q = need(P.PlayerAPI?._queue, "PlayerAPI._queue");
        need(q._queue && q._client?.setQueue, "setQueue");
        // "spotify:delimiter" marks the end, so Spotify does not append context tracks afterwards.
        const nextTracks = [...uris, "spotify:delimiter"].map((uri) => ({
          contextTrack: { uri, uid: "", metadata: { is_queued: "false" } },
          removed: [],
          blocked: [],
          provider: "context",
        }));
        // Seen after a Spotify update: error 3 right after the playlist was started, while Spotify
        // was still updating its queue, so the revision we sent was already outdated. A rejected
        // setQueue changes nothing, so retrying with the fresh revision is safe.
        for (let attempt = 1; ; attempt++) {
          const { prevTracks, queueRevision } = q._queue; // read fresh every attempt
          const res = await q._client.setQueue({ nextTracks, prevTracks, queueRevision });
          if (!res?.error) break;
          if (attempt === 3) throw new Error(`setQueue returned error ${res.error} ${res.reasons ?? ""}`);
          console.info(LOG, `setQueue returned error ${res.error}, retrying with the current queue revision`); // normal since the 2026-12-11 update
          await sleep(300);
        }
        await waitForQueue(uris);
      },
    },
    {
      name: "PlayerAPI.addToQueue",
      async run(uris) {
        const api = need(P.PlayerAPI, "PlayerAPI");
        need(api.clearQueue && api.addToQueue, "PlayerAPI queue methods");
        await api.clearQueue();
        await api.addToQueue(uris.map((uri) => ({ uri })));
        await waitForQueue(uris);
      },
    },
    {
      name: "Spicetify.addToQueue",
      async run(uris) {
        need(S.addToQueue, "Spicetify.addToQueue");
        await P.PlayerAPI?.clearQueue?.();
        await S.addToQueue(uris.map((uri) => ({ uri })));
        await waitForQueue(uris);
      },
    },
  ];

  const currentContextUri = () => S.Player?.data?.context?.uri ?? P.PlayerAPI?.getState?.()?.context?.uri;

  function reportPlaying(uris) {
    const now = currentTrackUri();
    console.info(LOG, `playing ${now} (${new Set(uris).has(now) ? "ours" : "NOT ours"}), context ${currentContextUri()}`);
  }

  // Preferred: really START the right-clicked playlist, at one of its tracks from the mix, then
  // replace everything after it with the rest of the mix. The playlist is then the genuine playing
  // context, so Spotify highlights it. (updateContext alone is ignored by Spotify 1.3.12.)
  // Returns false (and leaves the rest to the fallback) if it cannot do that.
  async function playInContext(uris, context) {
    // The first track has to belong to the context. Moving one of its tracks to the front only
    // affects which track plays first; the rest of the order stays the Fisher-Yates shuffle.
    const i = uris.findIndex((u) => context.tracks.has(u));
    if (i < 0) {
      console.info(LOG, "no track of the context playlist in the mix, using the fallback");
      return false;
    }
    const ordered = [uris[i], ...uris.slice(0, i), ...uris.slice(i + 1)];
    try {
      const api = need(P.PlayerAPI, "PlayerAPI");
      need(api.play, "PlayerAPI.play");
      await api.play({ uri: context.uri }, {}, { skipTo: { uri: ordered[0] } });
      const started = await waitFor(() => currentTrackUri() === ordered[0] && currentContextUri() === context.uri, 4000);
      if (!started) {
        if (currentTrackUri() !== ordered[0]) {
          throw new Error(`playlist did not start (playing ${currentTrackUri()}, context ${currentContextUri()})`);
        }
        console.warn(LOG, `track started but context reads ${currentContextUri()}, continuing`);
      }
      await runStrategies("queue", queueStrategies, ordered.slice(1));
      reportPlaying(uris);
      return true;
    } catch (e) {
      console.warn(LOG, "could not start the playlist as context, using the fallback", e);
      return false;
    }
  }

  // Fallback: fill the queue, try to relabel the context, skip into the queue.
  async function playViaQueue(uris, contextUri) {
    await runStrategies("queue", queueStrategies, uris);

    if (contextUri) {
      setPlayingContext(contextUri);
      // Changing the context could make Spotify reload the queue. If ours is gone, fill it again.
      await sleep(400);
      if (queueReadable() && !upcomingHeads().includes(uris[0])) {
        console.warn(LOG, "queue was replaced after setting the context, filling it again");
        await runStrategies("queue", queueStrategies, uris);
      }
    }

    S.Player.next();

    // If Spotify was still busy and played something else, our first track is still upcoming: skip once more.
    const wanted = new Set(uris);
    if (!(await waitFor(() => wanted.has(currentTrackUri()), 2000)) && upcomingHeads().includes(uris[0])) {
      console.warn(LOG, `skip landed on ${currentTrackUri()}, skipping once more`);
      S.Player.next();
      await waitFor(() => wanted.has(currentTrackUri()), 2000);
    }
    reportPlaying(uris);
  }

  // context: { uri, tracks: Set } of the playlist to show as playing, or null.
  async function playTracks(uris, context) {
    if (uris.length === 0) throw new Error("No playable tracks found");
    if (uris.length === 1) return S.Player.playUri(uris[0]);
    const before = currentTrackUri();
    disarmCleanup();
    if (!(context && (await playInContext(uris, context)))) await playViaQueue(uris, context?.uri);
    armCleanup(uris, before);
  }

  // ---------- Cleanup of leftovers ----------
  // Measured on Spotify 1.3.12 (and Shuffle+ has the same problem): when you start another playlist
  // after a shuffle, Spotify does NOT drop the mix. It carries the remaining mix tracks over as
  // queued entries (is_queued "true", new "q…" uids) and labels them "Next from: <new playlist>",
  // while the new playlist's own tracks never load. The addToQueue fallbacks have the same effect
  // by design ("Next in queue" survives playlist changes).
  // Fix (verified in the client): remove exactly those entries with PlayerAPI.removeFromQueue
  // ({ uri, uid }); Spotify then loads the new playlist normally. Only entries that are ours AND
  // flagged as queued are touched, so the new playlist's real tracks and the user's own queue stay.

  let leftovers = null; // { uris: Set, context, before } while a mix may linger
  let cleaning = false;

  const itemUri = (t) => t?.uri ?? t?.contextTrack?.uri;
  const queuedItems = () => P.PlayerAPI?._queue?._queueState?.queued ?? S.Queue?.queued ?? [];
  const rawNext = () => P.PlayerAPI?._queue?._queue?.nextTracks;
  const isFlaggedQueued = (t) => t?.contextTrack?.metadata?.is_queued === "true";

  // Our tracks that Spotify currently keeps as queued entries, as { uri, uid } for removeFromQueue.
  function ourQueuedEntries() {
    if (!leftovers) return [];
    const raw = rawNext();
    if (Array.isArray(raw)) {
      return raw
        .filter((t) => isFlaggedQueued(t) && leftovers.uris.has(t.contextTrack.uri))
        .map((t) => ({ uri: t.contextTrack.uri, uid: t.contextTrack.uid }));
    }
    return queuedItems()
      .filter((t) => leftovers.uris.has(itemUri(t)))
      .map((t) => ({ uri: itemUri(t), uid: t.uid ?? t.contextTrack?.uid }));
  }
  // Everything flagged as queued, ours or not (to never clear the user's own tracks).
  const allQueuedCount = () => {
    const raw = rawNext();
    return Array.isArray(raw) ? raw.filter(isFlaggedQueued).length : queuedItems().length;
  };

  function armCleanup(uris, before) {
    leftovers = { uris: new Set(uris), context: currentContextUri(), before };
  }
  function disarmCleanup() {
    leftovers = null;
    clearMarks();
  }

  // Compact view of the raw upcoming entries, for logs and shuffleWith.queue() (no BigInts, no huge objects).
  const describeEntry = (t) => ({
    uri: t?.contextTrack?.uri ?? t?.uri,
    uid: t?.contextTrack?.uid ?? t?.uid,
    queued: t?.contextTrack?.metadata?.is_queued,
    provider: t?.provider,
    removed: t?.removed,
    ours: !!leftovers?.uris.has(t?.contextTrack?.uri ?? t?.uri),
  });

  async function waitUntilRemoved(timeoutMs = 2000) {
    if (await waitFor(() => ourQueuedEntries().length === 0, timeoutMs)) return;
    const left = ourQueuedEntries();
    const raw = rawNext() ?? [];
    const details = raw.filter((t) => left.some((l) => l.uid === t?.contextTrack?.uid)).slice(0, 3).map(describeEntry);
    throw new Error(`${plural(left.length, "track")} still queued, e.g. ${JSON.stringify(details)}`);
  }

  // Measured: Spotify only exposes part of a long queue. Removing 80 entries made the next 20 of
  // ours slide into view with new uids. So remove in rounds, re-reading the queue each time, as long
  // as every round makes progress.
  async function removeInRounds(remove) {
    for (let round = 0; round < 20; round++) {
      const items = ourQueuedEntries(); // always what is left NOW (an earlier strategy may have done some)
      if (!items.length) return;
      await remove(items);
      const sent = new Set(items.map((i) => i.uid));
      const progressed = await waitFor(() => !ourQueuedEntries().some((e) => sent.has(e.uid)), 2000);
      if (!progressed) break;
    }
    await waitUntilRemoved(0);
  }

  const removalStrategies = [
    {
      name: "PlayerAPI.removeFromQueue",
      async run() {
        const api = need(P.PlayerAPI, "PlayerAPI");
        need(api.removeFromQueue, "PlayerAPI.removeFromQueue");
        await removeInRounds((items) => api.removeFromQueue(items));
      },
    },
    {
      name: "Spicetify.removeFromQueue",
      async run() {
        need(S.removeFromQueue, "Spicetify.removeFromQueue");
        await removeInRounds((items) => S.removeFromQueue(items));
      },
    },
    {
      // Last resort, only when everything queued is ours: never wipe tracks the user queued.
      name: "clearQueue",
      async run() {
        const ours = ourQueuedEntries().length;
        if (!ours) return;
        const all = allQueuedCount();
        if (ours !== all) throw new Error(`${all - ours} queued tracks are not ours, not clearing`);
        need(P.PlayerAPI?.clearQueue, "PlayerAPI.clearQueue");
        await P.PlayerAPI.clearQueue();
        await waitUntilRemoved();
      },
    },
  ];

  async function onSongChange() {
    if (!leftovers || cleaning) return;
    await sleep(600); // let Spotify update context and queue first
    if (!leftovers || cleaning) return;
    const current = currentTrackUri();
    const contextChanged = currentContextUri() !== leftovers.context;
    const leftTheMix = !leftovers.uris.has(current) && current !== leftovers.before; // "before": the previous button
    if (!contextChanged && !leftTheMix) return; // still listening to the mix

    clearMarks(); // the mix is over, even if removing its leftovers fails below
    cleaning = true;
    try {
      // Spotify may take a moment to flag the carried-over tracks as queued.
      await waitFor(() => ourQueuedEntries().length > 0, 2000);
      const ours = ourQueuedEntries();
      if (ours.length) {
        console.info(LOG, `you started something else, removing ${plural(ours.length, "leftover track")} of the mix`);
        await runStrategies("cleanup", removalStrategies);
      }
      disarmCleanup(); // nothing (left) to clean: the mix played out or was removed
    } catch (e) {
      console.warn(LOG, "could not remove leftover tracks", e);
    } finally {
      cleaning = false;
    }
  }

  S.Player?.addEventListener?.("songchange", () => onSongChange().catch((e) => console.warn(LOG, e)));

  // ---------- Markers on the other mixed playlists ----------
  // Spotify has only ONE playing context, so only one playlist of the mix gets Spotify's own
  // "playing" highlight. The others get a small shuffle icon next to their name in the sidebar
  // while the mix plays. This touches Spotify's DOM, which changes with updates, so every step is
  // optional and fails silently: no marker is fine, a broken shuffle is not.

  const MARK = "sw-mixed-mark";
  const MARK_STYLE = `
    .${MARK} { display:inline-flex; align-items:center; vertical-align:middle; margin-left:6px;
      color:var(--spice-button, #1db954); }
    .${MARK} svg { width:12px; height:12px; fill:currentColor; }
  `;
  let markedUris = [];
  let markObserver = null;
  let markTimer = null;
  let markWarned = false;

  function quietly(what, fn) {
    try {
      return fn();
    } catch (e) {
      if (!markWarned) console.warn(LOG, `sidebar markers disabled (${what})`, e);
      markWarned = true;
    }
  }

  // Ordered like the strategies: newest sidebar layout first. The URI only contains [A-Za-z0-9:].
  const sidebarTitleSelectors = (uri) => {
    const id = base62(uri);
    return [
      `[id="listrow-title-${uri}"]`, // Your Library (1.2+)
      `.main-rootlist-rootlistItem a[href="/playlist/${id}"]`, // old rootlist sidebar
      `nav a[href="/playlist/${id}"]`, // anything link-like in the sidebar
    ];
  };

  function sidebarTitles(uri) {
    for (const selector of sidebarTitleSelectors(uri)) {
      const found = [...document.querySelectorAll(selector)];
      if (found.length) return found;
    }
    return [];
  }

  function makeMark() {
    const mark = el("span", { className: MARK, title: "Part of your Shuffle with mix" });
    const icon = S.SVGIcons?.shuffle;
    if (icon) mark.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${icon}</svg>`;
    else mark.textContent = "⤮";
    return mark;
  }

  // Idempotent: only adds missing markers, so it can run after every sidebar re-render.
  function applyMarks() {
    quietly("apply", () => {
      for (const uri of markedUris) {
        for (const title of sidebarTitles(uri)) {
          if (!title.querySelector(`.${MARK}`)) title.append(makeMark());
        }
      }
    });
  }

  function clearMarks() {
    markedUris = [];
    quietly("clear", () => {
      markObserver?.disconnect();
      markObserver = null;
      clearTimeout(markTimer);
      document.querySelectorAll(`.${MARK}`).forEach((m) => m.remove());
    });
  }

  function markMixed(uris) {
    clearMarks();
    if (!uris.length) return;
    markedUris = uris;
    quietly("setup", () => {
      if (!document.getElementById("sw-mark-style")) {
        document.head.append(el("style", { id: "sw-mark-style", textContent: MARK_STYLE }));
      }
      applyMarks();
      // The sidebar is a virtualized React list: rows are re-created on scroll and on updates.
      markObserver = new MutationObserver(() => {
        clearTimeout(markTimer);
        markTimer = setTimeout(applyMarks, 150);
      });
      markObserver.observe(document.body, { childList: true, subtree: true });
    });
  }

  // ---------- Shuffle ----------

  function fisherYates(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  async function shuffleAndPlay(playlistUris, dedupe, contextUri) {
    S.showNotification(`Loading ${plural(playlistUris.length, "playlist")}…`);
    const lists = await Promise.all(playlistUris.map(getPlaylistTrackUris));
    let tracks = lists.flat();
    if (dedupe) tracks = [...new Set(tracks)];
    const i = playlistUris.indexOf(contextUri);
    const context = i >= 0 ? { uri: contextUri, tracks: new Set(lists[i]) } : null;
    await playTracks(fisherYates(tracks), context);
    // The playing context already has Spotify's highlight; mark the rest of the mix ourselves.
    if (tracks.length > 1) markMixed(playlistUris.filter((uri) => uri !== currentContextUri()));
    S.showNotification(
      `Shuffled ${plural(tracks.length, "track")} from ${plural(playlistUris.length, "playlist")}`
    );
  }

  // ---------- Modal ----------

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    for (const c of children) node.append(c);
    return node;
  }

  const STYLE = `
    .sw-wrap { display:flex; flex-direction:column; gap:12px; }
    .sw-search { width:100%; padding:8px 12px; border-radius:4px; border:none;
      background:var(--spice-main-elevated, #2a2a2a); color:var(--spice-text, #fff); }
    .sw-list { max-height:50vh; overflow-y:auto; display:flex; flex-direction:column; gap:2px; }
    .sw-row { display:flex; align-items:center; gap:10px; padding:6px 8px; border-radius:4px; cursor:pointer; }
    .sw-row:hover { background:var(--spice-highlight, rgba(255,255,255,.1)); }
    .sw-folder { opacity:.6; font-size:12px; margin-left:auto; }
    .sw-empty { opacity:.6; padding:6px 8px; }
    .sw-footer { display:flex; align-items:center; gap:12px; justify-content:space-between; }
    .sw-btn { padding:8px 24px; border-radius:500px; border:none; font-weight:700; cursor:pointer;
      background:var(--spice-button, #1db954); color:var(--spice-main, #000); }
    .sw-btn:disabled { opacity:.5; cursor:default; }
  `;

  // Name of a playlist that is not in the library (e.g. someone else's, not followed).
  async function getPlaylistName(uri) {
    try {
      const meta = await P.PlaylistAPI.getMetadata(uri);
      if (meta?.name) return meta.name;
    } catch {}
    try {
      const res = await S.CosmosAsync.get(`https://api.spotify.com/v1/playlists/${base62(uri)}?fields=name`);
      if (res?.name) return res.name;
    } catch {}
    return uri;
  }

  async function openModal(preselected) {
    const library = await getLibraryPlaylists();

    // Preselected playlists that are not in the library would otherwise be selected but invisible.
    const known = new Set(library.map((p) => p.uri));
    const extra = await Promise.all(
      preselected
        .filter((uri) => !known.has(uri))
        .map(async (uri) => ({ uri, name: await getPlaylistName(uri), folder: "not in library" }))
    );

    // Preselected first, the rest in library order
    const pre = new Set(preselected);
    const playlists = [
      ...extra,
      ...library.filter((p) => pre.has(p.uri)),
      ...library.filter((p) => !pre.has(p.uri)),
    ];
    const selected = new Set(preselected);

    const search = el("input", { className: "sw-search", placeholder: "Search playlists…" });
    const list = el("div", { className: "sw-list" });
    const dedupe = el("input", { type: "checkbox", checked: true });
    const button = el("button", { className: "sw-btn" });

    const updateButton = () => {
      button.textContent = `Shuffle (${selected.size})`;
      button.disabled = selected.size < 1;
    };

    const render = () => {
      const q = search.value.trim().toLowerCase();
      const rows = playlists
        .filter((p) => p.name.toLowerCase().includes(q) || p.folder.toLowerCase().includes(q))
        .map((p) => {
          const cb = el("input", { type: "checkbox", checked: selected.has(p.uri) });
          cb.addEventListener("change", () => {
            cb.checked ? selected.add(p.uri) : selected.delete(p.uri);
            updateButton();
          });
          return el(
            "label",
            { className: "sw-row" },
            cb,
            el("span", { textContent: p.name }),
            el("span", { className: "sw-folder", textContent: p.folder })
          );
        });
      list.replaceChildren(
        ...(rows.length ? rows : [el("div", { className: "sw-empty", textContent: "No matches" })])
      );
    };

    search.addEventListener("input", render);
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        // Shown as "playing": the right-clicked playlist, or the first ticked one if it was unticked.
        const contextUri = preselected.find((uri) => selected.has(uri)) ?? [...selected][0];
        await shuffleAndPlay([...selected], dedupe.checked, contextUri);
        S.PopupModal.hide();
      } catch (e) {
        console.error(LOG, e);
        S.showNotification(`Shuffle with: ${e?.message ?? e}`, true);
        updateButton();
      }
    });

    render();
    updateButton();

    const content = el(
      "div",
      { className: "sw-wrap" },
      el("style", { textContent: STYLE }),
      search,
      list,
      el("div", { className: "sw-footer" }, el("label", {}, dedupe, " Remove duplicates"), button)
    );

    S.PopupModal.display({ title: "Shuffle with…", content, isLarge: true });
    search.focus();
  }

  // ---------- Context menu ----------

  new S.ContextMenu.Item(
    "Shuffle with…",
    // the right-clicked playlist(s) are preselected
    (uris) =>
      openModal(uris).catch((e) => {
        console.error(LOG, e);
        S.showNotification(`Shuffle with: ${e?.message ?? e}`, true);
      }),
    (uris) => uris.length > 0 && uris.every(isPlaylist),
    "shuffle"
  ).register();

  // Debug helper for the DevTools console: which strategy each step used last.
  window.shuffleWith = {
    strategies: () => ({ ...lastUsed }),
    marked: () => [...markedUris],
    // The next 20 raw queue entries as Spotify holds them (queued flag, uid, ours or not).
    queue: () => (rawNext() ?? []).slice(0, 20).map(describeEntry),
  };

  // Versions before 2.0.0 stored the strategy permanently, which could stick to a fallback. Clean up.
  try {
    ["library", "tracks", "queue"].forEach((t) => localStorage.removeItem(`shuffle-with:strategy:${t}`));
  } catch {}

  console.log(LOG, "loaded");
})();
