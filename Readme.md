# Ambient Lyric Cast

Turn any screen (smart TV browser, monitor, tablet) into a full-screen display with album art, an ambient color glow, and time-synced lyrics.

- **TV display** (`/tv`): lightweight page that shows a 4-digit code, then the cover and lyrics.
- **Remote** (`/remote`): opened on a phone or laptop. Pick a music source, and it sends the song to the TV.
- **Server** (`/server`): small Node.js relay that pairs the two with the 4-digit code.

## What you need

- Node.js (LTS) from nodejs.org
- A computer to run the server. The TV and the remote must be on the same Wi-Fi network.

## Run it

1. Open a terminal in the `server` folder.
2. First time only: `npm install`
3. Start the server: `npm start`
4. The terminal prints two addresses: one for this computer (`localhost`) and one for your Wi-Fi (like `http://192.168.1.20:3000`).

## Use it

1. On the TV, open `http://YOUR-WIFI-ADDRESS:3000/tv`. A 4-digit code appears.
2. On your phone or laptop, open `http://YOUR-WIFI-ADDRESS:3000/remote`, type the code, and press Connect.
3. Pick a music source (below). The TV shows the cover and lyrics.
4. If lyrics appear early or late, use the -0.5s / +0.5s buttons on the remote. Music videos often have short intros, so a small adjustment is normal.

If the TV cannot open the page, allow Node.js through your computer's firewall (Windows asks the first time) and check that both devices use the same Wi-Fi.

## Music sources

**Demo:** fake songs for testing. No account needed.

**YouTube (recommended):** paste a YouTube or YouTube Music link (one song or a playlist). The video plays inside the remote page, so keep that page open and visible. The app guesses the artist and song from the video title, finds the album cover on iTunes and lyrics on LRCLIB. If the lyrics are wrong, type the real "Artist - Song" in the "Wrong lyrics?" box.

**Spotify (optional):** needs a Spotify Developer app.
1. Go to developer.spotify.com/dashboard and create an app.
2. Add this redirect URI exactly: `http://127.0.0.1:3000/remote` (Spotify does not accept `localhost`).
3. Spotify currently requires the app owner to have Premium, and limits the app to 5 users. Add your account under User Management.
4. Open the remote at `http://127.0.0.1:3000/remote` on the same computer (not through the Wi-Fi address), paste the Client ID, and press Connect Spotify.
5. Pause and skip from the remote also need Premium.

**Apple Music:** placeholder only, not built yet.

## Lyrics

Lyrics come from the free LRCLIB service. Some songs have no synced lyrics, and then the TV shows a message instead.

## Project structure

```text
ambient-lyric-cast/
├── server/
│   ├── package.json
│   ├── index.js          # web server + live connection between remote and TV
│   └── roomManager.js    # 4-digit codes and cleanup
├── client/
│   ├── index.html        # landing page
│   ├── tv.html
│   ├── remote.html
│   ├── styles/           # shared.css, tv.css, remote.css
│   └── js/
│       ├── tv.js         # TV screen logic and local clock
│       ├── remote.js     # pairing, sources, sending state to the TV
│       ├── lyricsEngine.js
│       └── adapters/     # demo, youtube, spotify, appleMusic
└── README.md
```