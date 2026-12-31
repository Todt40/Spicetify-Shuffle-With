// Runs the extension against a fake Spicetify and checks the fallback ("self-healing") logic.
// The fake player mimics what was measured on Spotify 1.3.12: setQueue is applied asynchronously,
// and skipping before that plays the old next track. No Spotify needed: `npm test`.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const CODE = fs.readFileSync(path.join(__dirname, "..", "src", "shuffle-with.js"), "utf8");

const TRACKS = {
  "spotify:playlist:a": [{ uri: "spotify:track:1" }, { uri: "spotify:track:2" }, { uri: "spotify:local:x" }],
  "spotify:playlist:b": [{ uri: "spotify:track:2" }, { uri: "spotify:track:3", isPlayable: false }, { uri: "spotify:track:4" }],
  "spotify:playlist:z": [{ uri: "spotify:track:9" }],
  "spotify:playlist:other": [{ uri: "spotify:track:o1" }, { uri: "spotify:track:o2" }, { uri: "spotify:track:o3" }],
};
const ALL_OURS = ["spotify:track:1", "spotify:track:2", "spotify:track:4", "spotify:track:9"];
const MODAL_ORDER = ["spotify:playlist:z", "spotify:playlist:a", "spotify:playlist:b"];

// Minimal DOM: just enough for the modal and the sidebar markers.
function fakeElement(tag) {
  return {
    tag, value: "", children: [], listeners: {}, parent: null,
    append(c) { c.parent = this; this.children.push(c); },
    replaceChildren(...c) { this.children = c; },
    addEventListener(e, f) { this.listeners[e] = f; },
    querySelector(sel) { return this.children.find((c) => sel === `.${c.className}`) ?? null; },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); },
    focus() {},
  };
}

// Sidebar of Your Library (1.2+): one title element per playlist, id "listrow-title-<uri>".
// Without opts.sidebar the document only has createElement, like a DOM the markers don't understand.
function fakeDocument(sidebar) {
  const doc = { createElement: fakeElement };
  if (!sidebar) return doc;
  const titles = Object.fromEntries(sidebar.map((uri) => [uri, fakeElement("p")]));
  const marks = () => Object.values(titles).flatMap((t) => t.children.filter((c) => c.className === "sw-mixed-mark"));
  const head = fakeElement("head");
  return Object.assign(doc, {
    titles, marks, head, body: fakeElement("body"),
    getElementById: (id) => head.children.find((c) => c.id === id) ?? null,
    querySelectorAll(sel) {
      if (sel === ".sw-mixed-mark") return marks();
      const m = sel.match(/^\[id="listrow-title-(.+)"\]$/);
      return m && titles[m[1]] ? [titles[m[1]]] : [];
    },
  });
}

function fakeStorage() {
  const m = new Map([["shuffle-with:strategy:queue", "Spicetify.addToQueue"]]); // left over from old versions
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), map: m };
}

// opts.break: internals to break or make misbehave:
//   "PlaylistAPI"               getContents throws
//   "play"                      PlayerAPI.play throws (forces the queue+skip fallback)
//   "play-silent"               PlayerAPI.play resolves but nothing starts
//   "setQueue-silent"           setQueue returns OK but is never applied
//   "next-race"                 the first skip plays the old next track instead of ours
//   "updateContext"             updateContext throws
//   "updateContext-drops-queue" the first updateContext replaces the queue with context tracks
//   "removeFromQueue-partial"   removeFromQueue only removes the first of the given entries
//   "queue-window"              nextTracks only exposes the first queued entry (long queues are paged)
//   "setQueue-stale-once"       the first setQueue is rejected with error 3 (outdated revision)
//   "PlaylistAPI-once"          loading each playlist fails once in every strategy (prefetch fails)
//   "flag-in-steps"             leftovers are flagged as queued in two steps (1 entry, the rest 300 ms later)
//   "mix-flagged"               the mix is flagged as queued while it still plays (Spotify 1.3.14)
// opts.sidebar: playlist URIs shown in the fake sidebar (enables the marker DOM)
async function load(opts = {}) {
  const broken = new Set(opts.break ?? []);
  const calls = [];
  const storage = fakeStorage();
  let item, modal;
  // Context tracks coming up next, as raw entries. setQueue lands here with uid "" and is_queued "false".
  let upcoming = [];
  const entries = (uris, uid, queued) => uris.map((uri) => ({ uri, uid: uid(uri), queued }));
  const setUpcoming = (uris, uid = (u) => `c-${u}`) => { upcoming = entries(uris, uid, "false"); };
  setUpcoming(["spotify:track:old-next"]);
  let pendingContext = null; // a started playlist whose tracks Spotify did not load (blocked by leftovers)
  let userQueue = []; // "Next in queue": addToQueue lands here, Spotify keeps it across playlists
  const songListeners = [];
  let applied = []; // the last list we put into the queue
  let context = "spotify:playlist:previous";
  let session = 1; // Spotify starts a new one on every play, not for skips or queued songs
  let raced = false, contextDropped = false, staleDone = false;
  const failedOnce = new Set(), failedCosmos = new Set();
  const player = { data: { item: { uri: "spotify:track:old" } } };

  const fill = (uris, source) => { applied = uris; userQueue = [...uris]; calls.push(source); };

  const Spicetify = {
    URI: {
      Type: { PLAYLIST: "playlist", PLAYLIST_V2: "playlist-v2" },
      fromString(u) { const p = u.split(":"); if (p[0] !== "spotify") throw new Error("bad uri"); return { type: p[1], id: p[2] }; },
    },
    ContextMenu: { Item: function (name, onClick, shouldAdd, icon) { item = { name, onClick, shouldAdd, icon }; this.register = () => calls.push("register"); } },
    PopupModal: { display(m) { modal = m; }, hide() { calls.push("hide"); } },
    showNotification: (m, isError) => calls.push(`notify${isError ? "!" : ""}: ${m}`),
    Player: Object.assign(player, {
      next() {
        calls.push("next");
        if (broken.has("next-race") && !raced) { raced = true; player.data.item = { uri: "spotify:track:old-next" }; return; }
        if (userQueue.length) player.data.item = { uri: userQueue.shift() };
        else if (upcoming.length) player.data.item = { uri: upcoming.shift().uri };
      },
      addEventListener(type, fn) { if (type === "songchange") songListeners.push(fn); },
      playUri(u) { calls.push(`playUri ${u}`); },
    }),
    addToQueue: async (list) => fill(list.map((t) => t.uri), "Spicetify.addToQueue"),
    CosmosAsync: {
      async get(url) {
        calls.push(`cosmos ${url.split("?")[0]}`);
        const m = url.match(/^sp:\/\/core-playlist\/v1\/playlist\/(.+)\/rows$/);
        if (m && broken.has("PlaylistAPI-once") && !failedCosmos.has(m[1])) { failedCosmos.add(m[1]); throw new Error("hiccup"); }
        if (m) return { rows: TRACKS[m[1]].map((t) => ({ link: t.uri, playable: t.isPlayable })) };
        throw new Error("unknown cosmos url");
      },
    },
    Platform: {
      RootlistAPI: {
        getContents: async () => ({ items: [
          { type: "playlist", uri: "spotify:playlist:a", name: "A", owner: { displayName: "Me" },
            images: [{ url: "spotify:image:big", width: 640 }, { url: "spotify:image:small", width: 60 }, { url: "spotify:image:mid", width: 300 }] },
          { type: "folder", name: "F", items: [{ type: "playlist", uri: "spotify:playlist:b", name: "B" }] },
        ] }),
      },
      PlaylistAPI: {
        async getContents(uri, o) {
          if (broken.has("PlaylistAPI")) throw new Error("PlaylistAPI.getContents is not a function");
          // "PlaylistAPI-once": every strategy fails on the first load of each playlist (Spotify hiccup).
          if (broken.has("PlaylistAPI-once") && !failedOnce.has(uri)) { failedOnce.add(uri); throw new Error("hiccup"); }
          calls.push(`PlaylistAPI ${uri} limit=${o?.limit}`);
          return { items: TRACKS[uri] };
        },
        getMetadata: async () => ({ name: "Foreign" }),
      },
      PlayerAPI: {
        clearQueue: async () => {
          userQueue = [];
          upcoming = upcoming.filter((e) => e.queued !== "true");
          loadPendingContext();
          calls.push("clearQueue");
        },
        removeFromQueue: async (items) => {
          if (broken.has("removeFromQueue")) throw new Error("removeFromQueue is not a function");
          const drop = new Set((broken.has("removeFromQueue-partial") ? items.slice(0, 1) : items).map((t) => `${t.uri}|${t.uid}`));
          userQueue = userQueue.filter((u) => !drop.has(`${u}|q-${u}`));
          upcoming = upcoming.filter((e) => !(e.queued === "true" && drop.has(`${e.uri}|${e.uid}`)));
          loadPendingContext();
          calls.push(`removeFromQueue ${items.length}`);
        },
        addToQueue: async (list) => fill(list.map((t) => t.uri), "PlayerAPI.addToQueue"),
        getState: () => ({ sessionId: `session-${session}`, context: { uri: context }, item: player.data.item }),
        async play(ctx, origin, opts) {
          if (broken.has("play")) throw new Error("PlayerAPI.play is not a function");
          calls.push(`play ${ctx.uri} at ${opts?.skipTo?.uri}`);
          if (broken.has("play-silent")) return;
          // Starts asynchronously: the context plays from skipTo, followed by its own tracks.
          setTimeout(() => {
            context = ctx.uri;
            session++;
            player.data.item = { uri: opts.skipTo.uri };
            setUpcoming(TRACKS[ctx.uri].map((t) => t.uri).filter((u) => u !== opts.skipTo.uri));
          }, 100);
        },
        updateContext(sessionId, ctx) {
          if (broken.has("updateContext")) throw new Error("updateContext is not a function");
          calls.push(`updateContext ${sessionId} ${ctx.uri} ${ctx.url}`);
          context = ctx.uri;
          if (broken.has("updateContext-drops-queue") && !contextDropped) { contextDropped = true; setUpcoming(["spotify:track:ctx"]); }
        },
        _queue: {
          _queue: {
            prevTracks: [],
            queueRevision: 7n,
            get nextTracks() {
              let list = [...entries(userQueue, (u) => `q-${u}`, "true"), ...upcoming];
              if (broken.has("queue-window")) { let seen = 0; list = list.filter((e) => e.queued !== "true" || seen++ < 1); }
              return list.map((e) => ({
                contextTrack: { uri: e.uri, uid: e.uid, metadata: { is_queued: e.queued } }, provider: "context",
              }));
            },
          },
          get _queueState() { return { nextUp: upcoming.map((e) => ({ uri: e.uri })), queued: userQueue.map((uri) => ({ uri })) }; },
          _client: {
            async setQueue(q) {
              calls.push("setQueue");
              if (broken.has("setQueue-stale-once") && !staleDone) { staleDone = true; return { error: 3, reasons: "" }; }
              const uris = q.nextTracks.map((t) => t.contextTrack.uri).filter((u) => u !== "spotify:delimiter");
              // Applied asynchronously, like on Spotify 1.3.12. "silent": accepted but never applied.
              if (!broken.has("setQueue-silent")) setTimeout(() => {
                applied = uris;
                setUpcoming(uris, () => "");
                // Spotify 1.3.14 flags the mix as queued right away, not only when it is carried over.
                if (broken.has("mix-flagged")) upcoming = uris.map((uri) => ({ uri, uid: `q-${uri}`, queued: "true", mix: true }));
              }, 150);
              return { error: 0, reasons: "" };
            },
          },
        },
      },
    },
  };

  const sandbox = {
    window: { Spicetify }, document: fakeDocument(opts.sidebar), localStorage: storage,
    console: { log() {}, info() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
  };
  if (opts.sidebar) sandbox.MutationObserver = class { observe() {} disconnect() {} };
  vm.runInNewContext(CODE, sandbox);
  await new Promise((r) => setTimeout(r, 10));

  const footerButtons = () => {
    const [cancel, shuffle] = modal.content.children[3].children[1].children;
    return { cancel, shuffle };
  };

  // Right-click playlist z, tick everything in the modal (except `untick`) and hit "Shuffle".
  async function shuffleAll({ untick = [] } = {}) {
    await item.onClick(["spotify:playlist:z"]);
    modal.content.children[2].children.forEach((row, i) => {
      const cb = row.children[0];
      const want = !untick.includes(MODAL_ORDER[i]);
      if (cb.checked !== want) { cb.checked = want; cb.listeners.change(); }
    });
    await footerButtons().shuffle.listeners.click();
  }

  // The user starts another playlist by hand: new context, but "Next in queue" survives.
  // Like measured on Spotify 1.3.12: leftover setQueue entries (uid "") are carried over as queued
  // entries with new "q…" uids, and the new playlist's own tracks do not load while they are there.
  function loadPendingContext() {
    if (pendingContext && !upcoming.some((e) => e.queued === "true")) {
      setUpcoming(TRACKS[pendingContext.uri].map((t) => t.uri).filter((u) => u !== pendingContext.first));
      pendingContext = null;
    }
  }
  // With the same context it is only a songchange, unless restart is set.
  async function userStarts(playlistUri, firstTrack, { restart = false } = {}) {
    const isNewContext = restart || playlistUri !== context;
    if (isNewContext) session++;
    context = playlistUri;
    player.data.item = { uri: firstTrack };
    if (isNewContext) {
      const carried = upcoming.filter((e) => e.uid === "" || e.mix).map((e) => ({ uri: e.uri, uid: `q-${e.uri}`, queued: "true" }));
      if (broken.has("flag-in-steps") && carried.length > 1) {
        // Like measured: Spotify first shows a few flagged entries, the rest shortly after.
        upcoming = carried.slice(0, 1);
        setTimeout(() => { upcoming = [...upcoming, ...carried.slice(1)]; }, 300);
      } else {
        upcoming = carried;
      }
      pendingContext = { uri: playlistUri, first: firstTrack };
      loadPendingContext();
    }
    songListeners.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 900)); // the extension waits ~600 ms before checking
  }

  return {
    item, calls, storage, shuffleAll, footerButtons, userStarts, window: sandbox.window, document: sandbox.document,
    get userQueue() { return [...userQueue]; },
    get upcoming() { return upcoming.map((e) => e.uri); },
    queueByHand: (uri) => userQueue.push(uri),
    dropQueue: () => { upcoming = []; userQueue = []; },
    get modal() { return modal; },
    get applied() { return [...applied].sort(); },
    get current() { return player.data.item.uri; },
    get context() { return context; },
    count: (name) => calls.filter((c) => c === name).length,
  };
}

test("registers the menu item only for playlists", async () => {
  const { item } = await load();
  assert.equal(item.name, "Shuffle with…");
  assert.equal(item.shouldAdd(["spotify:playlist:a"]), true);
  assert.equal(item.shouldAdd(["spotify:playlist:a", "spotify:album:x"]), false);
  assert.equal(item.shouldAdd(["garbage"]), false);
  assert.equal(item.shouldAdd([]), false);
});

// A modal row: [checkbox, cover, text(name, subtitle), round check]
const rowInfo = (r) => ({
  name: r.children[2].children[0].textContent,
  sub: r.children[2].children[1].textContent,
  checked: r.children[0].checked,
  cover: r.children[1].src ?? null,
});

test("modal lists library and foreign playlists, preselected first", async () => {
  const x = await load();
  await x.item.onClick(["spotify:playlist:z"]);
  const rows = x.modal.content.children[2].children.map(rowInfo);
  assert.deepEqual(rows.map((r) => [r.name, r.sub, r.checked]), [
    ["Foreign", "Not in your library", true],
    ["A", "Playlist • Me", false],
    ["B", "F", false],
  ]);
});

test("modal shows covers like Spotify: smallest image of at least 64 px, placeholder without one", async () => {
  const x = await load();
  await x.item.onClick(["spotify:playlist:z"]);
  const rows = x.modal.content.children[2].children.map(rowInfo);
  assert.equal(rows[1].cover, "https://i.scdn.co/image/mid");
  assert.equal(rows[2].cover, null, "B has no image: placeholder");
});

test("modal search also matches the subtitle (folder, owner)", async () => {
  const x = await load();
  await x.item.onClick(["spotify:playlist:z"]);
  const [, searchBox, list] = x.modal.content.children;
  const input = searchBox.children[0];
  input.value = "me";
  input.listeners.input();
  assert.deepEqual(list.children.map((r) => rowInfo(r).name), ["A"]);
  input.value = "nothing like this";
  input.listeners.input();
  assert.equal(list.children[0].textContent, "No playlists found");
});

test("modal cancel closes without playing", async () => {
  const x = await load();
  await x.item.onClick(["spotify:playlist:z"]);
  x.footerButtons().cancel.listeners.click();
  assert.ok(x.calls.includes("hide"));
  assert.ok(!x.calls.some((c) => c.startsWith("play ") || c === "setQueue"));
});

test("happy path: starts the clicked playlist as real context, queue holds the rest, no skip", async () => {
  const x = await load();
  await x.shuffleAll();
  assert.ok(x.calls.includes("play spotify:playlist:z at spotify:track:9"), "clicked playlist not started at its track");
  assert.equal(x.context, "spotify:playlist:z");
  assert.equal(x.current, "spotify:track:9");
  assert.deepEqual(x.applied, ALL_OURS.filter((u) => u !== "spotify:track:9"));
  assert.equal(x.count("setQueue"), 1);
  assert.equal(x.count("next"), 0);
  assert.ok(!x.calls.some((c) => c.startsWith("updateContext")));
  assert.ok(x.calls.includes("PlaylistAPI spotify:playlist:a limit=9999999"));
  assert.ok(x.calls.includes("notify: Shuffled 4 tracks from 3 playlists"));
  assert.ok(x.calls.includes("hide"));
});

test("unticked clicked playlist: the first ticked one becomes the context", async () => {
  const x = await load();
  await x.shuffleAll({ untick: ["spotify:playlist:z"] });
  assert.equal(x.context, "spotify:playlist:a");
  assert.ok(["spotify:track:1", "spotify:track:2"].includes(x.current), `playing ${x.current}`);
});

test("cleans up strategies stored permanently by older versions", async () => {
  const x = await load();
  assert.equal(x.storage.map.has("shuffle-with:strategy:queue"), false);
});

test("self-heals when PlaylistAPI breaks", async () => {
  const x = await load({ break: ["PlaylistAPI"] });
  await x.shuffleAll();
  assert.equal(x.window.shuffleWith.strategies().tracks, "cosmos-playlist");
  assert.equal(x.current, "spotify:track:9");
});

test("silently ignored setQueue falls back WITHOUT any skip", async () => {
  const x = await load({ break: ["setQueue-silent"] });
  await x.shuffleAll();
  assert.equal(x.window.shuffleWith.strategies().queue, "PlayerAPI.addToQueue");
  assert.equal(x.count("next"), 0, "a failed strategy must not skip");
  assert.equal(x.context, "spotify:playlist:z");
  assert.ok(x.calls.includes("hide"));
});

for (const how of ["play", "play-silent"]) {
  test(`fallback when the playlist can't be started (${how}): queue, relabel, skip once`, async () => {
    const x = await load({ break: [how] });
    await x.shuffleAll();
    assert.deepEqual(x.applied, ALL_OURS);
    assert.equal(x.count("next"), 1);
    assert.ok(ALL_OURS.includes(x.current), `playing ${x.current}`);
    const ctx = x.calls.indexOf("updateContext session-1 spotify:playlist:z context://spotify:playlist:z");
    assert.ok(ctx > x.calls.indexOf("setQueue") && ctx < x.calls.indexOf("next"), "relabel between queue and skip");
  });
}

test("fallback: a skip that lands on the old track is corrected with one more skip", async () => {
  const x = await load({ break: ["play", "next-race"] });
  await x.shuffleAll();
  assert.equal(x.count("next"), 2);
  assert.ok(ALL_OURS.includes(x.current), `playing ${x.current}`);
});

test("fallback: refills the queue when relabelling the context replaced it", async () => {
  const x = await load({ break: ["play", "updateContext-drops-queue"] });
  await x.shuffleAll();
  assert.equal(x.count("setQueue"), 2);
  assert.ok(ALL_OURS.includes(x.current), `playing ${x.current}`);
});

test("fallback: a broken updateContext never blocks playback", async () => {
  const x = await load({ break: ["play", "updateContext"] });
  await x.shuffleAll();
  assert.equal(x.window.shuffleWith.strategies().queue, "setQueue");
  assert.ok(ALL_OURS.includes(x.current));
  assert.ok(x.calls.includes("hide"));
});

test("setQueue leftovers carried into a new playlist are removed, so it loads normally", async () => {
  const x = await load();
  await x.shuffleAll();
  await x.userStarts("spotify:playlist:other", "spotify:track:o1");
  assert.deepEqual(x.upcoming, ["spotify:track:o2", "spotify:track:o3"], `upcoming: ${x.upcoming}`);
  assert.ok(x.calls.some((c) => c.startsWith("removeFromQueue")));
});

for (const [version, broken] of [["1.3.12", []], ["1.3.14", ["mix-flagged"]]]) {
  test(`cleanup: a song the user queued does not end the mix (${version})`, async () => {
    const x = await load({ sidebar: SIDEBAR, break: broken });
    await x.shuffleAll();
    const mixBefore = x.upcoming;
    await x.userStarts(x.context, "spotify:track:mine"); // the queued song plays, same context and session
    await new Promise((r) => setTimeout(r, 4000)); // longer than every wait in the cleanup
    assert.deepEqual(x.upcoming, mixBefore, "the mix goes on");
    assert.deepEqual([...x.window.shuffleWith.marked()], ["spotify:playlist:a", "spotify:playlist:b"], "markers stay");
    await x.userStarts("spotify:playlist:other", "spotify:track:o1");
    assert.deepEqual(x.upcoming, ["spotify:track:o2", "spotify:track:o3"], "leaving the mix still cleans up");
    assert.deepEqual([...x.window.shuffleWith.marked()], []);
  });

  test(`cleanup: starting the same playlist again ends the mix (${version})`, async () => {
    const x = await load({ break: broken });
    await x.shuffleAll({ untick: ["spotify:playlist:z"] }); // the context is playlist a, which is part of the mix
    // The first mix track can already be upcoming in playlist a, then the shuffle returns before setQueue is applied.
    await new Promise((r) => setTimeout(r, 300));
    await x.userStarts("spotify:playlist:a", "spotify:track:1", { restart: true });
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(x.upcoming, ["spotify:track:2", "spotify:local:x"]);
  });
}

test("leftovers of the addToQueue fallback are removed, the user's own queued track stays", async () => {
  const x = await load({ break: ["setQueue-silent"] });
  await x.shuffleAll();
  assert.ok(x.userQueue.length > 0, "mix should sit in the user queue");
  x.queueByHand("spotify:track:mine");
  await x.userStarts("spotify:playlist:other", "spotify:track:o1");
  assert.deepEqual(x.userQueue, ["spotify:track:mine"]);
});

test("without removeFromQueue: never clears when the user queued own tracks", async () => {
  const x = await load({ break: ["setQueue-silent", "removeFromQueue"] });
  await x.shuffleAll();
  x.queueByHand("spotify:track:mine");
  const clearsBefore = x.count("clearQueue");
  await x.userStarts("spotify:playlist:other", "spotify:track:o1");
  assert.equal(x.count("clearQueue"), clearsBefore);
  assert.ok(x.userQueue.includes("spotify:track:mine"));
});

test("without removeFromQueue: clears when everything queued is ours", async () => {
  const x = await load({ break: ["removeFromQueue"] });
  await x.shuffleAll();
  await x.userStarts("spotify:playlist:other", "spotify:track:o1");
  assert.equal(x.count("clearQueue"), 1);
  assert.deepEqual(x.upcoming, ["spotify:track:o2", "spotify:track:o3"]);
});

test("no cleanup while the mix is still playing", async () => {
  const x = await load();
  await x.shuffleAll();
  const upcomingBefore = x.upcoming.length;
  x.window.Spicetify.Player.next(); // next mix track, same context
  await x.userStarts(x.context, x.current); // just a songchange inside the mix
  assert.ok(!x.calls.some((c) => c.startsWith("removeFromQueue")));
  assert.equal(x.upcoming.length, upcomingBefore - 1, "the rest of the mix must stay");
});

const SIDEBAR = ["spotify:playlist:a", "spotify:playlist:b", "spotify:playlist:z", "spotify:playlist:other"];
const markedTitles = (doc) => Object.keys(doc.titles).filter((uri) => doc.titles[uri].children.length > 0);

test("markers: the other mixed playlists get a sidebar marker, the playing one does not", async () => {
  const x = await load({ sidebar: SIDEBAR });
  await x.shuffleAll();
  assert.deepEqual(markedTitles(x.document), ["spotify:playlist:a", "spotify:playlist:b"]);
  assert.deepEqual([...x.window.shuffleWith.marked()], ["spotify:playlist:a", "spotify:playlist:b"]);
  assert.equal(x.document.marks().length, 2, "one marker per playlist, never duplicated");
});

test("markers: removed when another playlist is started", async () => {
  const x = await load({ sidebar: SIDEBAR });
  await x.shuffleAll();
  await x.userStarts("spotify:playlist:other", "spotify:track:o1");
  assert.deepEqual(markedTitles(x.document), []);
  assert.deepEqual([...x.window.shuffleWith.marked()], []);
});

test("markers: stay while the mix is still playing", async () => {
  const x = await load({ sidebar: SIDEBAR });
  await x.shuffleAll();
  x.window.Spicetify.Player.next();
  await x.userStarts(x.context, x.current);
  assert.deepEqual(markedTitles(x.document), ["spotify:playlist:a", "spotify:playlist:b"]);
});

test("markers: a new shuffle replaces the old markers", async () => {
  const x = await load({ sidebar: SIDEBAR });
  await x.shuffleAll();
  await x.shuffleAll({ untick: ["spotify:playlist:b"] });
  assert.deepEqual(markedTitles(x.document), ["spotify:playlist:a"]);
});

test("markers: a DOM without the sidebar API never breaks the shuffle", async () => {
  const x = await load(); // document only has createElement
  await x.shuffleAll();
  assert.equal(x.current, "spotify:track:9");
  assert.ok(x.calls.includes("hide"));
});

test("cleanup: a removal that only partly works is continued in more rounds, not given up", async () => {
  const x = await load({ break: ["removeFromQueue-partial"] });
  await x.shuffleAll();
  await x.userStarts("spotify:playlist:other", "spotify:track:o1");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(x.window.shuffleWith.strategies().cleanup, "PlayerAPI.removeFromQueue");
  assert.equal(x.count("clearQueue"), 0, "no need for the last resort");
  assert.deepEqual(x.upcoming, ["spotify:track:o2", "spotify:track:o3"]);
});

test("setQueue rejected once (outdated revision) is retried instead of falling back", async () => {
  const x = await load({ break: ["setQueue-stale-once"] });
  await x.shuffleAll();
  assert.equal(x.window.shuffleWith.strategies().queue, "setQueue");
  assert.equal(x.count("setQueue"), 2);
  assert.equal(x.current, "spotify:track:9");
});

test("cleanup: a paged queue is removed in rounds by the first strategy", async () => {
  const x = await load({ break: ["queue-window"] });
  await x.shuffleAll();
  await x.userStarts("spotify:playlist:other", "spotify:track:o1");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(x.window.shuffleWith.strategies().cleanup, "PlayerAPI.removeFromQueue");
  assert.ok(x.count("removeFromQueue 1") >= 2, "one entry per round");
  assert.deepEqual(x.upcoming, ["spotify:track:o2", "spotify:track:o3"]);
});

test("cleanup: a run still busy with the old mix never disarms a newer shuffle", async () => {
  const x = await load({ sidebar: SIDEBAR });
  await x.shuffleAll();
  x.dropQueue(); // nothing left to remove: the old run waits ~2 s for flagged entries
  await x.userStarts("spotify:playlist:other", "spotify:track:o1"); // old run starts
  await x.shuffleAll(); // new mix while the old run is still waiting
  await new Promise((r) => setTimeout(r, 2500)); // old run finishes
  assert.deepEqual([...x.window.shuffleWith.marked()], ["spotify:playlist:a", "spotify:playlist:b"], "new markers kept");
  await x.userStarts("spotify:playlist:other", "spotify:track:o1"); // leaving the NEW mix still cleans up
  assert.ok(x.calls.some((c) => c.startsWith("removeFromQueue")), "new mix stayed armed");
  assert.deepEqual(x.upcoming, ["spotify:track:o2", "spotify:track:o3"]);
});

test("performance: tracks load while picking, Shuffle does not load them again", async () => {
  const x = await load();
  await x.item.onClick(["spotify:playlist:z"]);
  const loads = (uri) => x.calls.filter((c) => c === `PlaylistAPI ${uri} limit=9999999`).length;
  assert.equal(loads("spotify:playlist:z"), 1, "the right-clicked playlist loads when the modal opens");
  const rows = x.modal.content.children[2].children;
  const cbA = rows[1].children[0];
  cbA.checked = true;
  cbA.listeners.change();
  assert.equal(loads("spotify:playlist:a"), 1, "a ticked playlist starts loading right away");
  cbA.checked = false; cbA.listeners.change();
  cbA.checked = true; cbA.listeners.change();
  await x.footerButtons().shuffle.listeners.click();
  assert.equal(loads("spotify:playlist:a"), 1, "loaded once, reused by Shuffle");
  assert.equal(loads("spotify:playlist:z"), 1);
  assert.equal(x.current, "spotify:track:9");
});

test("performance: a failed prefetch is retried on Shuffle", async () => {
  const x = await load({ break: ["PlaylistAPI-once"] });
  await x.shuffleAll();
  assert.equal(x.current, "spotify:track:9");
  assert.ok(x.calls.includes("hide"));
});

test("performance: the modal closes as soon as the music plays, before the queue is filled", async () => {
  const x = await load();
  await x.shuffleAll();
  const hide = x.calls.indexOf("hide");
  assert.ok(hide > x.calls.indexOf("play spotify:playlist:z at spotify:track:9"), "after the playlist started");
  assert.ok(hide < x.calls.indexOf("setQueue"), "before the queue was filled");
  assert.equal(x.count("hide"), 1);
});

test("cleanup: leftovers flagged in steps are removed in one round, by the first strategy", async () => {
  const x = await load({ break: ["flag-in-steps"] });
  await x.shuffleAll();
  await x.userStarts("spotify:playlist:other", "spotify:track:o1");
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(x.calls.filter((c) => c.startsWith("removeFromQueue")), ["removeFromQueue 3"]);
  assert.equal(x.window.shuffleWith.strategies().cleanup, "PlayerAPI.removeFromQueue");
  assert.deepEqual(x.upcoming, ["spotify:track:o2", "spotify:track:o3"]);
});
