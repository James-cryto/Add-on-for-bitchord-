# bitchord-muzo-addon

BitChord add-on that streams lossless FLAC through the Muzo Data API (`data.kouzu.in`).

## Run

```bash
export MUZO_API_KEY=...            # your key (rotate the one you pasted in chat)
export ADDON_SECRET=$(openssl rand -hex 16)
export PUBLIC_URL=https://music.example.com   # HTTPS is required by BitChord
node server.js
```

Put it behind HTTPS (Caddy, nginx, Cloudflare Tunnel). In BitChord: **Sources → add addon**, paste
`$PUBLIC_URL/$ADDON_SECRET/manifest.json`.

## How it works

- `GET /{secret}/manifest.json`: declares `search` + `stream` resources.
- `GET /{secret}/search?q=`: finds YouTube video ids (Muzo has no search endpoint).
- `GET /{secret}/stream/{videoId}`: asks Muzo for the FLAC link, returns a descriptor
  pointing at this server's `/file/` route.
- `GET /{secret}/file/{videoId}`: proxies the Muzo CDN with the key as a Bearer token, passing
  `Range` through so seeking works. The key never reaches the app.

Each stream lookup uses a Muzo daily credit; resolved CDN links are cached 15 minutes.

## Test

`npm test` runs the add-on against a mock Muzo server.
