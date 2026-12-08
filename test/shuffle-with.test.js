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
};
const ALL_OURS = ["spotify:track:1", "spotify:track:2", "spotify:track:4", "spotify:track:9"];
const MODAL_ORDER = ["spotify:playlist:z", "spotify:playlist:a", "spotify:playlist:b"];

// Minimal DOM: just enough for the modal.
function fakeElement(tag) {
  return {
    tag, value: "", children: [], listeners: {},
    append(c) { this.children.push(c); },
    replaceChildren(...c) { this.children = c; },
    addEventListener(e, f) { this.listeners[e] = f; },
    focus() {},
  };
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
async function load(opts = {}) {
  const broken = new Set(opts.break ?? []);
  const calls = [];
  const storage = fakeStorage();
  let item, modal;
  let upcoming = ["spotify:track:old-next"]; // what Spotify shows as coming up next
  let applied = []; // the last list we put into the queue
  let context = "spotify:playlist:previous";
  let raced = false, contextDropped = false;
  const player = { data: { item: { uri: "spotify:track:old" } } };

  const fill = (uris, source) => { applied = uris; upcoming = [...uris]; calls.push(source); };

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
        if (upcoming.length) player.data.item = { uri: upcoming.shift() };
      },
      playUri(u) { calls.push(`playUri ${u}`); },
    }),
    addToQueue: async (list) => fill(list.map((t) => t.uri), "Spicetify.addToQueue"),
    CosmosAsync: {
      async get(url) {
        calls.push(`cosmos ${url.split("?")[0]}`);
        const m = url.match(/^sp:\/\/core-playlist\/v1\/playlist\/(.+)\/rows$/);
        if (m) return { rows: TRACKS[m[1]].map((t) => ({ link: t.uri, playable: t.isPlayable })) };
        throw new Error("unknown cosmos url");
      },
    },
    Platform: {
      RootlistAPI: {
        getContents: async () => ({ items: [
          { type: "playlist", uri: "spotify:playlist:a", name: "A" },
          { type: "folder", name: "F", items: [{ type: "playlist", uri: "spotify:playlist:b", name: "B" }] },
        ] }),
      },
      PlaylistAPI: {
        async getContents(uri, o) {
          if (broken.has("PlaylistAPI")) throw new Error("PlaylistAPI.getContents is not a function");
          calls.push(`PlaylistAPI ${uri} limit=${o?.limit}`);
          return { items: TRACKS[uri] };
        },
        getMetadata: async () => ({ name: "Foreign" }),
      },
      PlayerAPI: {
        clearQueue: async () => { upcoming = []; calls.push("clearQueue"); },
        addToQueue: async (list) => fill(list.map((t) => t.uri), "PlayerAPI.addToQueue"),
        getState: () => ({ sessionId: "session-1", context: { uri: context }, item: player.data.item }),
        async play(ctx, origin, opts) {
          if (broken.has("play")) throw new Error("PlayerAPI.play is not a function");
          calls.push(`play ${ctx.uri} at ${opts?.skipTo?.uri}`);
          if (broken.has("play-silent")) return;
          // Starts asynchronously: the context plays from skipTo, followed by its own tracks.
          setTimeout(() => {
            context = ctx.uri;
            player.data.item = { uri: opts.skipTo.uri };
            upcoming = TRACKS[ctx.uri].map((t) => t.uri).filter((u) => u !== opts.skipTo.uri);
          }, 100);
        },
        updateContext(sessionId, ctx) {
          if (broken.has("updateContext")) throw new Error("updateContext is not a function");
          calls.push(`updateContext ${sessionId} ${ctx.uri} ${ctx.url}`);
          context = ctx.uri;
          if (broken.has("updateContext-drops-queue") && !contextDropped) { contextDropped = true; upcoming = ["spotify:track:ctx"]; }
        },
        _queue: {
          _queue: { prevTracks: [], queueRevision: 7n },
          get _queueState() { return { nextUp: upcoming.map((uri) => ({ uri })), queued: [] }; },
          _client: {
            async setQueue(q) {
              calls.push("setQueue");
              const uris = q.nextTracks.map((t) => t.contextTrack.uri).filter((u) => u !== "spotify:delimiter");
              // Applied asynchronously, like on Spotify 1.3.12. "silent": accepted but never applied.
              if (!broken.has("setQueue-silent")) setTimeout(() => { applied = uris; upcoming = [...uris]; }, 150);
              return { error: 0, reasons: "" };
            },
          },
        },
      },
    },
  };

  const sandbox = {
    window: { Spicetify }, document: { createElement: fakeElement }, localStorage: storage,
    console: { log() {}, info() {}, warn() {}, error() {} }, setTimeout,
  };
  vm.runInNewContext(CODE, sandbox);
  await new Promise((r) => setTimeout(r, 10));

  // Right-click playlist z, tick everything in the modal (except `untick`) and hit "Shuffle".
  async function shuffleAll({ untick = [] } = {}) {
    await item.onClick(["spotify:playlist:z"]);
    modal.content.children[2].children.forEach((row, i) => {
      const cb = row.children[0];
      const want = !untick.includes(MODAL_ORDER[i]);
      if (cb.checked !== want) { cb.checked = want; cb.listeners.change(); }
    });
    await modal.content.children[3].children[1].listeners.click();
  }

  return {
    item, calls, storage, shuffleAll, window: sandbox.window,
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

test("modal lists library and foreign playlists, preselected first", async () => {
  const x = await load();
  await x.item.onClick(["spotify:playlist:z"]);
  const rows = x.modal.content.children[2].children.map((r) => [r.children[1].textContent, r.children[2].textContent, r.children[0].checked]);
  assert.deepEqual(rows, [["Foreign", "not in library", true], ["A", "", false], ["B", "F", false]]);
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
