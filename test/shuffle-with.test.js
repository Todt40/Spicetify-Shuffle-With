// Runs the extension against a fake Spicetify and checks the fallback ("self-healing") logic.
// No Spotify needed: `npm test`.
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
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

// opts.break: names of internals to break, e.g. ["PlaylistAPI", "setQueue-silent"]
async function load(opts = {}, storage = fakeStorage()) {
  const broken = new Set(opts.break ?? []);
  const calls = [];
  let item, modal, queued = [];
  const player = { data: { item: { uri: "spotify:track:old" } } };
  const playNextFromQueue = () => { if (queued.length) player.data.item = { uri: queued[0] }; };

  const Spicetify = {
    URI: {
      Type: { PLAYLIST: "playlist", PLAYLIST_V2: "playlist-v2" },
      fromString(u) { const p = u.split(":"); if (p[0] !== "spotify") throw new Error("bad uri"); return { type: p[1], id: p[2] }; },
    },
    ContextMenu: { Item: function (name, onClick, shouldAdd, icon) { item = { name, onClick, shouldAdd, icon }; this.register = () => calls.push("register"); } },
    PopupModal: { display(m) { modal = m; }, hide() { calls.push("hide"); } },
    showNotification: (m, isError) => calls.push(`notify${isError ? "!" : ""}: ${m}`),
    Player: Object.assign(player, { next() { calls.push("next"); playNextFromQueue(); }, playUri(u) { calls.push(`playUri ${u}`); } }),
    addToQueue: async (list) => { queued = list.map((t) => t.uri); calls.push("Spicetify.addToQueue"); },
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
        clearQueue: async () => { queued = []; calls.push("clearQueue"); },
        addToQueue: async (list) => { queued = list.map((t) => t.uri); calls.push("PlayerAPI.addToQueue"); },
        getState: () => ({ sessionId: "session-1" }),
        updateContext(sessionId, ctx) {
          if (broken.has("updateContext")) throw new Error("updateContext is not a function");
          calls.push(`updateContext ${sessionId} ${ctx.uri} ${ctx.url}`);
        },
        _queue: {
          _queue: { prevTracks: [], queueRevision: "r" },
          _client: {
            setQueue(q) {
              calls.push("setQueue");
              // "silent": Spotify accepts the call but ignores it, like after an internal change.
              if (!broken.has("setQueue-silent")) queued = q.nextTracks.map((t) => t.contextTrack.uri);
            },
          },
        },
      },
    },
  };

  const context = {
    window: { Spicetify }, document: { createElement: fakeElement }, localStorage: storage,
    console: { log() {}, info() {}, warn() {}, error() {} }, setTimeout,
  };
  vm.runInNewContext(CODE, context);
  await new Promise((r) => setTimeout(r, 10));

  // Right-click playlist z, then tick everything in the modal and hit "Shuffle".
  // untick: playlist URIs to untick before shuffling.
  async function shuffleAll({ untick = [] } = {}) {
    await item.onClick(["spotify:playlist:z"]);
    const list = modal.content.children[2];
    const rows = list.children;
    const uris = ["spotify:playlist:z", "spotify:playlist:a", "spotify:playlist:b"]; // modal order
    rows.forEach((row, i) => {
      const cb = row.children[0];
      const want = !untick.includes(uris[i]);
      if (cb.checked !== want) { cb.checked = want; cb.listeners.change(); }
    });
    await modal.content.children[3].children[1].listeners.click();
  }

  return { item, calls, storage, shuffleAll, get modal() { return modal; }, get queued() { return queued; }, window: context.window };
}

const realTracks = (q) => [...q].filter((u) => u !== "spotify:delimiter").sort();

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

test("happy path: Shuffle+ strategies, filters and dedupes", async () => {
  const x = await load();
  await x.shuffleAll();
  assert.deepEqual(realTracks(x.queued), ["spotify:track:1", "spotify:track:2", "spotify:track:4", "spotify:track:9"]);
  assert.ok(x.calls.includes("PlaylistAPI spotify:playlist:a limit=9999999"));
  assert.ok(x.calls.includes("setQueue"));
  assert.ok(x.calls.includes("notify: Shuffled 4 tracks from 3 playlists"));
  assert.ok(x.calls.includes("hide"));
});

test("self-heals when PlaylistAPI breaks and remembers the fallback", async () => {
  const x = await load({ break: ["PlaylistAPI"] });
  await x.shuffleAll();
  assert.deepEqual(realTracks(x.queued), ["spotify:track:1", "spotify:track:2", "spotify:track:4", "spotify:track:9"]);
  assert.equal(x.window.shuffleWith.strategies().tracks, "cosmos-playlist");

  // Next session: the remembered strategy goes first, the broken one is not even tried.
  const y = await load({ break: ["PlaylistAPI"] }, x.storage);
  await y.shuffleAll();
  assert.ok(!y.calls.some((c) => c.startsWith("PlaylistAPI")));
});

test("self-heals when setQueue is silently ignored", async () => {
  const x = await load({ break: ["setQueue-silent"] });
  await x.shuffleAll();
  assert.ok(x.calls.includes("setQueue"));
  assert.ok(x.calls.includes("PlayerAPI.addToQueue"));
  assert.equal(x.window.shuffleWith.strategies().queue, "PlayerAPI.addToQueue");
  assert.ok(x.calls.includes("hide"));
});

test("marks the right-clicked playlist as playing, before skipping (like Shuffle+)", async () => {
  const x = await load();
  await x.shuffleAll();
  const ctx = x.calls.indexOf("updateContext session-1 spotify:playlist:z context://spotify:playlist:z");
  assert.ok(ctx !== -1, "updateContext not called with the clicked playlist");
  assert.ok(ctx > x.calls.indexOf("setQueue") && ctx < x.calls.indexOf("next"));
});

test("falls back to the first ticked playlist when the clicked one was unticked", async () => {
  const x = await load();
  await x.shuffleAll({ untick: ["spotify:playlist:z"] });
  assert.ok(x.calls.some((c) => c.startsWith("updateContext session-1 spotify:playlist:a ")));
});

test("a broken updateContext never blocks playback", async () => {
  const x = await load({ break: ["updateContext"] });
  await x.shuffleAll();
  assert.equal(x.window.shuffleWith.strategies().queue, "setQueue");
  assert.ok(x.calls.includes("hide"));
});
