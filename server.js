// BitChord add-on: lossless (FLAC) streaming through the Muzo Data API.
// No dependencies. Node 18+.
//
// Env:
//   MUZO_API_KEY   (required) your Muzo key. Never sent to BitChord.
//   ADDON_SECRET   (required) random string; becomes part of the add-on URL.
//   PUBLIC_URL     public HTTPS base URL, e.g. https://music.example.com (on Render it defaults
//                  to RENDER_EXTERNAL_URL, so you can leave it unset there)
//   PORT           (optional) default 8080
//   MUZO_BASE      (optional) default https://data.kouzu.in
//
// Add-on URL to paste into BitChord > Sources:  PUBLIC_URL/ADDON_SECRET/manifest.json

import http from "node:http";
import { Readable } from "node:stream";
import { timingSafeEqual } from "node:crypto";

const KEY = process.env.MUZO_API_KEY;
const SECRET = process.env.ADDON_SECRET;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
const PORT = Number(process.env.PORT || 8080);
const MUZO_BASE = (process.env.MUZO_BASE || "https://data.kouzu.in").replace(/\/+$/, "");

if (!KEY || !SECRET || !PUBLIC_URL) {
  console.error("Set MUZO_API_KEY, ADDON_SECRET and PUBLIC_URL.");
  process.exit(1);
}

const ID_RE = /^[A-Za-z0-9_-]{11}$/; // YouTube video id
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// ---------- helpers ----------
const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(body));
};

const safeEq = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function parseDuration(text) {
  if (!text) return 0;
  return text.split(":").reduce((acc, p) => acc * 60 + Number(p), 0) || 0;
}

// ---------- search (YouTube result page; Muzo itself has no search) ----------
const searchCache = new Map(); // q -> {at, tracks}
const SEARCH_TTL = 5 * 60 * 1000;

async function searchTracks(q) {
  const hit = searchCache.get(q);
  if (hit && Date.now() - hit.at < SEARCH_TTL) return hit.tracks;

  const r = await fetch("https://www.youtube.com/results?" + new URLSearchParams({ search_query: q }), {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error("search upstream " + r.status);
  const html = await r.text();

  const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) throw new Error("search page format changed");
  const data = JSON.parse(m[1]);

  const tracks = [];
  const walk = (node) => {
    if (!node || typeof node !== "object" || tracks.length >= 20) return;
    if (node.videoRenderer?.videoId) {
      const v = node.videoRenderer;
      const secs = parseDuration(v.lengthText?.simpleText);
      if (ID_RE.test(v.videoId) && secs > 0) {
        tracks.push({
          id: v.videoId,
          title: v.title?.runs?.[0]?.text || "",
          artist: (v.ownerText?.runs?.[0]?.text || "").replace(/ - Topic$/, ""),
          album: "",
          duration: secs,
          artworkURL: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
          format: "FLAC",
          audioQuality: "LOSSLESS",
        });
      }
    }
    for (const k in node) walk(node[k]);
  };
  walk(data);

  searchCache.set(q, { at: Date.now(), tracks });
  return tracks;
}

// ---------- Muzo ----------
const cdnCache = new Map(); // id -> {url, at}
const CDN_TTL = 15 * 60 * 1000;

async function muzoResolve(id) {
  const r = await fetch(`${MUZO_BASE}/api/v1/stream/lossless?` + new URLSearchParams({ id }), {
    headers: { "X-API-Key": KEY, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) {
    const err = new Error("muzo " + r.status);
    err.status = r.status;
    throw err;
  }
  const body = await r.json();
  const url = body.url || (Array.isArray(body.urls) ? body.urls[0] : "");
  if (!/^https?:\/\//.test(url || "")) {
    const err = new Error("no stream url");
    err.status = 404;
    throw err;
  }
  cdnCache.set(id, { url, at: Date.now() });
  return url;
}

async function cdnUrl(id, force = false) {
  const hit = cdnCache.get(id);
  if (!force && hit && Date.now() - hit.at < CDN_TTL) return hit.url;
  return muzoResolve(id);
}

// Muzo's CDN wants the key as a Bearer token; the proxy keeps it server-side.
async function fetchCdn(url, range) {
  const headers = { Authorization: `Bearer ${KEY}`, "Accept-Encoding": "identity" };
  if (range) headers.Range = range;
  return fetch(url, { headers, redirect: "follow" });
}

function upstreamStatus(status) {
  if (status === 429) return 429; // daily quota
  if (status === 401 || status === 403) return 502; // our key problem, not the client's
  if (status === 404) return 404;
  return 502;
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, "http://x");

  if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true });
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
    });
    return res.end();
  }

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2 || !safeEq(parts[0], SECRET)) return json(res, 404, { error: "not found" });
  const [, route, id] = parts;

  if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });

  if (route === "manifest.json" && parts.length === 2) {
    return json(res, 200, {
      id: "app.bitchord-muzo-addon",
      name: "Muzo Lossless",
      version: "1.0.0",
      description: "Lossless FLAC streams via the Muzo Data API",
      resources: ["search", "stream"],
      types: ["track"],
      contentType: "music",
    });
  }

  if (route === "search" && parts.length === 2) {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
    if (!q) return json(res, 200, { tracks: [], albums: [], artists: [], playlists: [] });
    try {
      return json(res, 200, { tracks: await searchTracks(q), albums: [], artists: [], playlists: [] });
    } catch (e) {
      console.error("search failed:", e.message);
      return json(res, 502, { error: "search unavailable" });
    }
  }

  if (route === "stream" && parts.length === 3) {
    if (!ID_RE.test(id)) return json(res, 404, { error: "unknown track" });
    try {
      await cdnUrl(id); // confirms Muzo has it, and warms the cache for /file
    } catch (e) {
      console.error("muzo resolve failed:", id, e.message);
      return json(res, upstreamStatus(e.status), { error: "no lossless stream" });
    }
    return json(res, 200, {
      url: `${PUBLIC_URL}/${SECRET}/file/${id}`,
      format: "FLAC",
      quality: "lossless",
      codec: "flac",
      container: "flac",
      manifest: "none",
    });
  }

  if (route === "file" && parts.length === 3) {
    if (!ID_RE.test(id)) return json(res, 404, { error: "unknown track" });
    const range = req.headers.range;
    try {
      let up = await fetchCdn(await cdnUrl(id), range);
      if ([401, 403, 404, 410].includes(up.status)) {
        // cached CDN link probably expired: re-resolve once (costs a Muzo credit)
        up = await fetchCdn(await cdnUrl(id, true), range);
      }
      if (!up.ok && up.status !== 206) return json(res, upstreamStatus(up.status), { error: "upstream error" });

      const out = {
        "Content-Type": up.headers.get("content-type") || "audio/flac",
        "Accept-Ranges": "bytes",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "private, max-age=0",
      };
      for (const h of ["content-length", "content-range"]) {
        const v = up.headers.get(h);
        if (v) out[h] = v;
      }
      res.writeHead(up.status, out);
      if (!up.body) return res.end();
      const stream = Readable.fromWeb(up.body);
      req.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy());
      return stream.pipe(res);
    } catch (e) {
      console.error("file failed:", id, e.message);
      if (!res.headersSent) return json(res, upstreamStatus(e.status), { error: "stream failed" });
      return res.destroy();
    }
  }

  return json(res, 404, { error: "not found" });
}

http
  .createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error("unhandled:", e);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.destroy();
    });
  })
  .listen(PORT, () => console.log(`Muzo add-on on :${PORT}\nManifest: ${PUBLIC_URL}/${SECRET}/manifest.json`));
