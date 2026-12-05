import test from "node:test";
import assert from "node:assert/strict";

const source = await (await import("node:fs/promises")).readFile(
  new URL("./external-sources.js", import.meta.url), "utf8"
);
const { default: worker } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);

function makeKV(initial = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [
    key, typeof value === "string" ? value : JSON.stringify(value)
  ]));
  return {
    values,
    async get(key, type) {
      const value = values.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    async list({ prefix = "", limit = 1000, cursor } = {}) {
      const names = [...values.keys()].filter(key => key.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const keys = names.slice(start, start + limit).map(name => ({ name }));
      const next = start + limit;
      return {
        keys,
        list_complete: next >= names.length,
        cursor: next >= names.length ? undefined : String(next)
      };
    }
  };
}

function request(path, { method = "GET", token, body, origin = "https://radio.example" } = {}) {
  const headers = { Origin: origin };
  if (token) headers.Authorization = "Bearer " + token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request("https://worker.example" + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
}

const env = store => ({
  ADMIN_TOKEN: "test-secret",
  ALLOWED_ORIGIN: "https://radio.example",
  RADIO_ARCHIVE: store
});

test("health reports configured service", async () => {
  const response = await worker.fetch(request("/api/health"), env(makeKV()));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).configured, true);
});

test("admin routes reject requests without a token", async () => {
  const response = await worker.fetch(request("/api/admin/pending"), env(makeKV()));
  assert.equal(response.status, 401);
});

test("legacy pending and published arrays migrate to per-item KV keys", async () => {
  const pending = { id: "p1", source: "archive.org", kind: "audio", sourceUrl: "https://archive.org/details/demo", fileName: "pending.mp3" };
  const published = { id: "a1", source: "archive.org", kind: "audio", sourceUrl: "https://archive.org/details/demo", fileName: "approved.mp3" };
  const store = makeKV({ pending: [pending], published: [published] });

  const pendingResponse = await worker.fetch(request("/api/admin/pending", { token: "test-secret" }), env(store));
  assert.equal(pendingResponse.status, 200);
  assert.equal((await pendingResponse.json()).items.length, 1);
  assert.equal(store.values.has("pending"), false);

  const playlistResponse = await worker.fetch(request("/api/playlist"), env(store));
  assert.equal(playlistResponse.status, 200);
  assert.equal((await playlistResponse.json()).tracks.length, 1);
  assert.equal(store.values.has("published"), false);
  assert.equal([...store.values.keys()].some(key => key.startsWith("pending:item:")), true);
  assert.equal([...store.values.keys()].some(key => key.startsWith("published:item:")), true);
});

test("approved pending item is persisted and removed from the queue", async () => {
  const item = { id: "p2", source: "archive.org", kind: "audio", sourceUrl: "https://archive.org/details/demo", fileName: "mix.mp3", title: "Test mix" };
  const store = makeKV({ pending: [item] });
  const approve = await worker.fetch(request("/api/admin/approve", {
    method: "POST", token: "test-secret", body: { ids: ["p2"] }
  }), env(store));
  assert.equal(approve.status, 200);
  assert.equal((await approve.json()).approved, 1);

  const queue = await worker.fetch(request("/api/admin/pending", { token: "test-secret" }), env(store));
  assert.equal((await queue.json()).items.length, 0);
  const playlist = await worker.fetch(request("/api/playlist"), env(store));
  assert.equal((await playlist.json()).tracks[0].title, "Test mix");
});

test("Archive.org checks are paginated and already-published files are skipped", async () => {
  const url = "https://archive.org/details/demo-collection";
  const existing = {
    id: "already-there", source: "archive.org", kind: "audio",
    sourceUrl: url, fileName: "track-000.mp3", url: "https://archive.org/download/demo-collection/track-000.mp3"
  };
  const store = makeKV({ published: [existing] });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const target = new URL(input);
    if (target.hostname === "archive.org" && target.pathname.startsWith("/metadata/")) {
      return Response.json({
        metadata: { title: "Demo collection", creator: "Test" },
        files: Array.from({ length: 305 }, (_, index) => ({
          name: "track-" + String(index).padStart(3, "0") + ".mp3",
          size: "1000"
        }))
      });
    }
    if (target.hostname === "archive.org" && init.method === "HEAD") {
      return new Response(null, { status: 200, headers: { "content-type": "audio/mpeg" } });
    }
    throw new Error("Unexpected fetch: " + target.href);
  };

  try {
    const response = await worker.fetch(request("/api/admin/check", {
      method: "POST", token: "test-secret", body: { url }
    }), env(store));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.items.length, 299);
    assert.equal(result.truncated, true);
    assert.equal(result.nextOffset, 300);
    assert.equal(result.items.some(item => item.fileName === "track-000.mp3"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
