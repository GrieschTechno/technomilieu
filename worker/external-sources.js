const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
const MAX_PENDING = 300;
const MAX_PUBLISHED = 500;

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
    const redirect = await fetch(canonical, { redirect: "follow" });
    canonical = redirect.url;
    const finalUrl = new URL(canonical);
    if (!/(^|\.)soundcloud\.com$/i.test(finalUrl.hostname)) throw new Error("SoundCloud-Kurzlink führt zu einer fremden Domain.");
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
async function checkArchive(url) {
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
  const candidates = files.slice(0, 100);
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
        const tracks = await readList(store, "published");
        return json({ tracks }, 200, headers);
      }
      if (url.pathname.startsWith("/api/admin/")) {
        const store = await requireAdmin(request, env);
        if (store instanceof Response) return store;
        if (url.pathname === "/api/admin/pending" && request.method === "GET") {
          return json({ items: await readList(store, "pending") }, 200, headers);
        }
        if (url.pathname === "/api/admin/check" && request.method === "POST") {
          const body = await request.json();
          const sourceUrl = safeUrl(body.url);
          const host = sourceUrl.hostname.replace(/^www\./, "").toLowerCase();
          let candidates;
          if (host === "soundcloud.com" || host === "on.soundcloud.com") candidates = await checkSoundCloud(sourceUrl);
          else if (host === "archive.org") candidates = await checkArchive(sourceUrl);
          else if (["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host)) candidates = await checkYouTube(sourceUrl);
          else throw new Error("Nur SoundCloud, Archive.org und YouTube sind zugelassen.");
          const pending = await readList(store, "pending");
          const room = Math.max(0, MAX_PENDING - pending.length);
          candidates = candidates.slice(0, room);
          await store.put("pending", JSON.stringify([...pending, ...candidates]));
          return json({ items: candidates, truncated: candidates.length === 0, message: candidates.length ? "Prüfung abgeschlossen. Einträge warten auf Admin-Freigabe." : "Warteliste voll." }, 200, headers);
        }
        if (url.pathname === "/api/admin/approve" && request.method === "POST") {
          const body = await request.json();
          const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
          if (!ids.size) throw new Error("Keine Einträge ausgewählt.");
          const pending = await readList(store, "pending");
          const published = await readList(store, "published");
          const approved = pending.filter(item => ids.has(item.id)).map(item => ({ ...item, status: "published", approvedAt: new Date().toISOString() }));
          if (!approved.length) throw new Error("Keine passenden wartenden Einträge gefunden.");
          const unique = new Map(published.map(item => [item.id, item]));
          for (const item of approved) {
            if (!published.some(existing => existing.sourceUrl === item.sourceUrl && existing.fileName === item.fileName && existing.kind === item.kind)) unique.set(item.id, item);
          }
          const nextPublished = [...unique.values()].slice(-MAX_PUBLISHED);
          await store.put("published", JSON.stringify(nextPublished));
          await store.put("pending", JSON.stringify(pending.filter(item => !ids.has(item.id))));
          return json({ approved: approved.length, published: nextPublished.length }, 200, headers);
        }
        if (url.pathname === "/api/admin/reject" && request.method === "POST") {
          const body = await request.json();
          const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
          const pending = await readList(store, "pending");
          const next = pending.filter(item => !ids.has(item.id));
          await store.put("pending", JSON.stringify(next));
          return json({ rejected: pending.length - next.length }, 200, headers);
        }
        return json({ error: "Admin-Endpunkt nicht gefunden." }, 404, headers);
      }
      return json({ error: "Nicht gefunden." }, 404, headers);
    } catch (error) {
      return json({ error: error && error.message ? error.message : "Unbekannter Fehler." }, 400, headers);
    }
  }
};