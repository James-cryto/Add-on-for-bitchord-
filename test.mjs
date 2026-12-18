// Spins up a mock Muzo + the add-on, then checks the BitChord-facing behavior.
import http from "node:http";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";

const KEY = "test-key-123", SECRET = "s3cret", AUDIO = Buffer.alloc(100000, 7);
let resolveCalls = 0;

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/api/v1/stream/lossless") {
    if (req.headers["x-api-key"] !== KEY) { res.writeHead(401); return res.end(); }
    resolveCalls++;
    if (u.searchParams.get("id") === "MISSINGxxxx1") { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ url: "http://127.0.0.1:9101/cdn/a.flac" }));
  }
  if (u.pathname === "/cdn/a.flac") {
    if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(403); return res.end(); }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
    if (m) {
      const s = +m[1], e = m[2] ? +m[2] : AUDIO.length - 1;
      res.writeHead(206, { "Content-Type": "audio/flac", "Content-Range": `bytes ${s}-${e}/${AUDIO.length}`, "Content-Length": e - s + 1 });
      return res.end(AUDIO.subarray(s, e + 1));
    }
    res.writeHead(200, { "Content-Type": "audio/flac", "Content-Length": AUDIO.length });
    return res.end(AUDIO);
  }
  res.writeHead(404); res.end();
}).listen(9101);

const addon = spawn("node", ["server.js"], {
  env: { ...process.env, MUZO_API_KEY: KEY, ADDON_SECRET: SECRET, PUBLIC_URL: "https://m.example.com", PORT: "9102", MUZO_BASE: "http://127.0.0.1:9101" },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((r) => addon.stdout.once("data", r));

const B = `http://127.0.0.1:9102/${SECRET}`;
let failed = false;
const t = async (name, fn) => { try { await fn(); console.log("ok  ", name); } catch (e) { failed = true; console.log("FAIL", name, "-", e.message); } };

await t("wrong secret -> 404", async () => assert.equal((await fetch(`http://127.0.0.1:9102/nope/manifest.json`)).status, 404));
await t("manifest", async () => {
  const m = await (await fetch(`${B}/manifest.json`)).json();
  assert.deepEqual(m.resources, ["search", "stream"]); assert.equal(m.contentType, "music");
});
await t("empty search", async () => assert.deepEqual((await (await fetch(`${B}/search?q=`)).json()).tracks, []));
await t("stream descriptor + key not leaked", async () => {
  const r = await fetch(`${B}/stream/dQw4w9WgXcQ`); const raw = await r.text(); const d = JSON.parse(raw);
  assert.equal(r.status, 200); assert.equal(d.format, "FLAC"); assert.equal(d.manifest, "none");
  assert.equal(d.url, `https://m.example.com/${SECRET}/file/dQw4w9WgXcQ`);
  assert.ok(!raw.includes(KEY) && !raw.includes("127.0.0.1:9101"));
});
await t("file full download", async () => {
  const r = await fetch(`${B}/file/dQw4w9WgXcQ`); const b = Buffer.from(await r.arrayBuffer());
  assert.equal(r.status, 200); assert.equal(b.length, AUDIO.length);
});
await t("file range (seeking) -> 206", async () => {
  const r = await fetch(`${B}/file/dQw4w9WgXcQ`, { headers: { Range: "bytes=50000-50999" } });
  assert.equal(r.status, 206); assert.equal(r.headers.get("content-range"), "bytes 50000-50999/100000");
  assert.equal((await r.arrayBuffer()).byteLength, 1000);
});
await t("cdn link cached (no extra Muzo credits)", async () => assert.equal(resolveCalls, 1));
await t("unknown on Muzo -> 404", async () => assert.equal((await fetch(`${B}/stream/MISSINGxxxx1`)).status, 404));
await t("bad id -> 404", async () => assert.equal((await fetch(`${B}/stream/not-an-id`)).status, 404));

addon.kill(); mock.close();
process.exit(failed ? 1 : 0);
