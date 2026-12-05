const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
const MAX_PENDING = 300;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}
function cors(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.ALLOWED_ORIGIN || "";
  const headers = { "Vary": "Origin" };
  if (allowed && origin === allowed) headers["Access-Control-Allow-Origin"] = origin;
  headers["Access-Control-Allow-Methods"] = "GET,POST,OPTIONS";
  headers["Access-Control-Allow-Headers"] = "Content-Type,Authorization";
  headers["Access-Control-Max-Age"] = "86400";
  return headers;
}
function authorized(request, env) {
  const expected = env.ADMIN_TOKEN || "";
  const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return Boolean(expected && supplied && supplied === expected);
}
function getStore(env) {
  if (!env.RADIO_ARCHIVE) throw new Error("KV_BINDING_MISSING");
  return env.RADIO_ARCHIVE;
}
async function readList(store, key) {
  return (await store.get(key, "json")) || [];
}
function fingerprint(item) {
  return [item.source || "", item.kind || "", item.sourceUrl || "", item.fileName || item.url || item.embedUrl || ""].join("|");
}
async function publishedStorageKey(item) {
  const bytes = new TextEncoder().encode(fingerprint(item));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return "published:item:" + hex;
}
async function pendingStorageKey(item) {
  const bytes = new TextEncoder().encode(fingerprint(item));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return "pending:item:" + hex;
}
async function migrateLegacyCollection(store, legacyKey, keyFor) {
  // Deterministic per-item keys make a repeated migration safe.
  const legacy = await readList(store, legacyKey);
  for (const item of legacy) await store.put(await keyFor(item), JSON.stringify(item));
  if (legacy.length) await store.delete(legacyKey);
}
async function readCollection(store, legacyKey, prefix, keyFor) {
  await migrateLegacyCollection(store, legacyKey, keyFor);
  const items = [];
  let cursor;
  do {
    const page = await store.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    const records = await Promise.all(page.keys.map(key => store.get(key.name, "json")));
    items.push(...records.filter(Boolean));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return items;
}
async function readPublished(store) {
  return readCollection(store, "published", "published:item:", publishedStorageKey);
}
async function readPending(store) {
  return readCollection(store, "pending", "pending:item:", pendingStorageKey);
}
function cleanText(value, fallback = "") {
  return String(value || fallback).replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, 240);
}
function safeUrl(raw) {
  if (typeof raw !== "string" || raw.length > 2048) throw new Error("Ungültige URL.");
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error("Nur HTTPS-Links werden akzeptiert.");
  return url;
}
function archiveIdentifier(url) {
  if (!/(^|\.)archive\.org$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "details" || parts[0] === "download" || parts[0] === "metadata") return parts[1] || null;
  return null;
}
function youtubeId(url) {
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  if (host === "youtu.be") return url.pathname.split("/").filter(Boolean)[0] || null;
  if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
    if (url.pathname === "/watch") return url.searchParams.get("v");
    const parts = url.pathname.split("/").filter(Boolean);
    if (["embed", "shorts", "live"].includes(parts[0])) return parts[1] || null;
  }
  return null;
}
async function checkSoundCloud(url) {
  const host = url.hostname.toLowerCase();
  if (!(host === "soundcloud.com" || host === "www.soundcloud.com" || host === "on.soundcloud.com")) throw new Error("Kein gültiger SoundCloud-Link.");
  let canonical = url.href;
  if (host === "on.soundcloud.com") {
    let current = new URL(canonical);
    let resolved = false;
    for (let hop = 0; hop < 5; hop++) {
      const redirect = await fetch(current.href, { redirect: "manual" });
      if (redirect.status >= 300 && redirect.status < 400) {
        const location = redirect.headers.get("Location");
        if (!location) throw new Error("SoundCloud-Kurzlink enthält kein gültiges Weiterleitungsziel.");
        const next = new URL(location, current);
        if (next.protocol !== "https:" || !/(^|\.)soundcloud\.com$/i.test(next.hostname)) {
          throw new Error("SoundCloud-Kurzlink führt außerhalb von SoundCloud.");
        }
        current = next;
        continue;
      }
      if (!redirect.ok) throw new Error("SoundCloud-Kurzlink konnte nicht aufgelöst werden (HTTP " + redirect.status + ").");
      canonical = current.href;
      resolved = true;
      break;
    }
    if (!resolved) throw new Error("Zu viele Weiterleitungen beim SoundCloud-Kurzlink.");
  }
  const endpoint = "https://soundcloud.com/oembed?format=json&url=" + encodeURIComponent(canonical);
  const response = await fetch(endpoint, { headers: { "Accept": "application/json" } });
  if (!response.ok) throw new Error("SoundCloud konnte den Link nicht einbetten (HTTP " + response.status + ").");
  const data = await response.json();
  return [{
    id: crypto.randomUUID(),
    source: "soundcloud",
    kind: "soundcloud",
    title: cleanText(data.title, "SoundCloud Track / Playlist"),
    artist: cleanText(data.author_name, "SoundCloud"),
    sourceUrl: canonical,
    embedUrl: "https://w.soundcloud.com/player/?url=" + encodeURIComponent(canonical) + "&auto_play=false&hide_related=true&show_comments=false&show_user=true&show_reposts=false&visual=false",
    status: "pending",
    checkedAt: new Date().toISOString(),
    note: "Offizieller SoundCloud-Player erforderlich; Plattformkennzeichnung bleibt sichtbar."
  }];
}
async function checkArchive(url, offset = 0) {
  const identifier = archiveIdentifier(url);
  if (!identifier || !/^[a-zA-Z0-9._-]{1,120}$/.test(identifier)) throw new Error("Archive.org-Link muss auf /details/, /download/ oder /metadata/ mit einer gültigen Kennung zeigen.");
  const response = await fetch("https://archive.org/metadata/" + encodeURIComponent(identifier));
  if (!response.ok) throw new Error("Archive.org-Metadaten nicht erreichbar (HTTP " + response.status + ").");
  const metadata = await response.json();
  if (!metadata || !Array.isArray(metadata.files)) throw new Error("Archive.org liefert keine Dateiliste für diese Sammlung.");
  const files = metadata.files.filter(file => file && typeof file.name === "string" && AUDIO_EXT.test(file.name) && !file.name.endsWith("_meta.xml") && !file.private);
  if (!files.length) throw new Error("Keine unterstützten Audiodateien in diesem Archive.org-Eintrag gefunden.");
  const collectionTitle = cleanText(metadata.metadata && metadata.metadata.title, identifier);
  const artist = cleanText(metadata.metadata && (metadata.metadata.creator || metadata.metadata.artist), "Archive.org");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= files.length) {
    throw new Error("Ungültiger Archive.org-Dateibereich.");
  }
  const candidates = files.slice(offset, offset + MAX_PENDING);
  const checked = [];
  for (let offset = 0; offset < candidates.length; offset += 8) {
    const batch = await Promise.all(candidates.slice(offset, offset + 8).map(async file => {
    const directUrl = "https://archive.org/download/" + encodeURIComponent(identifier) + "/" + file.name.split("/").map(encodeURIComponent).join("/");
    let probe;
    try {
      probe = await fetch(directUrl, { method: "HEAD", redirect: "follow" });
      if (probe.status === 405 || probe.status === 501) {
        probe = await fetch(directUrl, { headers: { "Range": "bytes=0-0" }, redirect: "follow" });
        if (probe.body) await probe.body.cancel();
      }
    } catch (error) {
      return null;
    }
    if (!probe.ok && probe.status !== 206) return null;
    const contentType = probe.headers.get("content-type") || "";
    return {
      id: crypto.randomUUID(),
      source: "archive.org",
      kind: "audio",
      title: cleanText(file.title || file.name.replace(/\.[^.]+$/, "")),
      artist,
      collectionTitle,
      sourceUrl: url.href,
      url: directUrl,
      fileName: file.name,
      fileSize: Number(file.size) || null,
      contentType,
      status: "pending",
      checkedAt: new Date().toISOString(),
      note: "Datei-Endpunkt erreichbar (HTTP " + probe.status + "). Browser-Wiedergabe wird nach Freigabe geprüft."
    };
    }));
    checked.push(...batch);
  }
  const usable = checked.filter(Boolean);
  if (!usable.length) throw new Error("Audiodateien wurden in den Metadaten gefunden, aber kein direkter Datei-Endpunkt war erreichbar.");
  usable.truncated = offset + candidates.length < files.length;
  usable.nextOffset = usable.truncated ? offset + candidates.length : null;
  return usable;
}
async function checkYouTube(url) {
  const id = youtubeId(url);
  if (!id || !/^[A-Za-z0-9_-]{6,20}$/.test(id)) throw new Error("Bitte einen direkten YouTube-Video-Link einfügen. Playlist-Links werden hier nicht als Audioquelle übernommen.");
  const endpoint = "https://www.youtube.com/oembed?url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + id) + "&format=json";
  const response = await fetch(endpoint);
  if (!response.ok) throw new Error("YouTube-Video nicht öffentlich einbettbar (HTTP " + response.status + ").");
  const data = await response.json();
  return [{
    id: crypto.randomUUID(),
    source: "youtube",
    kind: "youtube",
    title: cleanText(data.title, "YouTube-Video"),
    artist: cleanText(data.author_name, "YouTube"),
    sourceUrl: "https://www.youtube.com/watch?v=" + id,
    embedUrl: "https://www.youtube-nocookie.com/embed/" + id + "?playsinline=1&controls=1&rel=0",
    status: "pending",
    checkedAt: new Date().toISOString(),
    note: "Nur sichtbare Video-Einbettung. Kein Audio-only-Extrakt und keine Hintergrundwiedergabe."
  }];
}
async function requireAdmin(request, env) {
  if (!authorized(request, env)) return json({ error: "Admin-Anmeldung erforderlich." }, 401, cors(request, env));
  try { return getStore(env); } catch { return json({ error: "Cloudflare KV RADIO_ARCHIVE ist nicht verbunden." }, 503, cors(request, env)); }
}
export default {
  async fetch(request, env) {
    const headers = cors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        return json({ ok: true, service: "TEKKNO MILIEU RADIO external-source API", configured: Boolean(env.ADMIN_TOKEN && env.RADIO_ARCHIVE) }, 200, headers);
      }
      if (url.pathname === "/api/playlist" && request.method === "GET") {
        const store = getStore(env);
        const tracks = await readPublished(store);
        return json({ tracks }, 200, headers);
      }
      if (url.pathname.startsWith("/api/admin/")) {
        const store = await requireAdmin(request, env);
        if (store instanceof Response) return store;
        if (url.pathname === "/api/admin/pending" && request.method === "GET") {
          return json({ items: await readPending(store) }, 200, headers);
        }
        if (url.pathname === "/api/admin/check" && request.method === "POST") {
          const body = await request.json();
          const sourceUrl = safeUrl(body.url);
          const host = sourceUrl.hostname.replace(/^www\./, "").toLowerCase();
          let candidates;
          if (host === "soundcloud.com" || host === "on.soundcloud.com") candidates = await checkSoundCloud(sourceUrl);
          else if (host === "archive.org") {
            const offset = body.offset === undefined ? 0 : Number(body.offset);
            candidates = await checkArchive(sourceUrl, offset);
          }
          else if (["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host)) candidates = await checkYouTube(sourceUrl);
          else throw new Error("Nur SoundCloud, Archive.org und YouTube sind zugelassen.");
          const sourceTruncated = Boolean(candidates.truncated);
          const sourceNextOffset = candidates.nextOffset ?? null;
          await migrateLegacyCollection(store, "published", publishedStorageKey);
          const pending = await readPending(store);
          const known = new Set(await Promise.all(pending.map(fingerprint)));
          const room = Math.max(0, MAX_PENDING - pending.length);
          const accepted = [];
          const currentOffset = body.offset === undefined ? 0 : Number(body.offset);
          let queueFull = false;
          let nextOffset = sourceNextOffset;
          for (let index = 0; index < candidates.length; index++) {
            const item = candidates[index];
            const fingerprintValue = fingerprint(item);
            if (known.has(fingerprintValue)) continue;
            const publishedKey = await publishedStorageKey(item);
            const pendingKey = await pendingStorageKey(item);
            if (await store.get(publishedKey) || await store.get(pendingKey)) {
              known.add(fingerprintValue);
              continue;
            }
            if (accepted.length >= room) {
              queueFull = true;
              nextOffset = currentOffset + index;
              break;
            }
            known.add(fingerprintValue);
            accepted.push(item);
          }
          if (accepted.length) {
            for (const item of accepted) await store.put(await pendingStorageKey(item), JSON.stringify(item));
          }
          const truncated = sourceTruncated || queueFull;
          const message = accepted.length
            ? (truncated ? "Teilprüfung abgeschlossen. Weitere Dateien können über „Weitere Dateien prüfen“ geladen werden." : "Prüfung abgeschlossen. Einträge warten auf Admin-Freigabe.")
            : (queueFull ? "Warteliste voll. Nach Freigabe oder Ablehnung erneut versuchen." : "Keine neuen Einträge in diesem Bereich: Diese Quellen sind bereits in der Warteliste.");
          return json({ items: accepted, truncated, nextOffset, message }, 200, headers);
        }
        if (url.pathname === "/api/admin/approve" && request.method === "POST") {
          const body = await request.json();
          const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
          if (!ids.size) throw new Error("Keine Einträge ausgewählt.");
          const pending = await readPending(store);
          const approved = pending.filter(item => ids.has(item.id)).map(item => ({ ...item, status: "published", approvedAt: new Date().toISOString() }));
          if (!approved.length) throw new Error("Keine passenden wartenden Einträge gefunden.");
          let added = 0;
          for (const item of approved) {
            const key = await publishedStorageKey(item);
            if (!(await store.get(key))) {
              await store.put(key, JSON.stringify(item));
              added++;
            }
          }
          for (const item of approved) await store.delete(await pendingStorageKey(item));
          return json({ approved: approved.length, added, published: (await readPublished(store)).length }, 200, headers);
        }
        if (url.pathname === "/api/admin/reject" && request.method === "POST") {
          const body = await request.json();
          const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
          const pending = await readPending(store);
          const rejected = pending.filter(item => ids.has(item.id));
          for (const item of rejected) await store.delete(await pendingStorageKey(item));
          return json({ rejected: rejected.length }, 200, headers);
        }
        return json({ error: "Admin-Endpunkt nicht gefunden." }, 404, headers);
      }
      return json({ error: "Nicht gefunden." }, 404, headers);
    } catch (error) {
      return json({ error: error && error.message ? error.message : "Unbekannter Fehler." }, 400, headers);
    }
  }
};