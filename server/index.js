const path = require("path");
const os = require("os");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const rooms = require("./roomManager");

const PORT = process.env.PORT || 3000;
const CLIENT_DIR = path.join(__dirname, "..", "client");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 512 * 1024 // refuse any single message bigger than 512 KB
});

// Serve everything in the client folder (html, css, js)
app.use(express.static(CLIENT_DIR));

// Friendly page addresses: /tv and /remote
app.get("/tv", (req, res) => res.sendFile(path.join(CLIENT_DIR, "tv.html")));
app.get("/remote", (req, res) => res.sendFile(path.join(CLIENT_DIR, "remote.html")));
app.get("/check", (req, res) => res.sendFile(path.join(CLIENT_DIR, "check.html")));

// The QR code library (installed with npm) is shared with the TV page from here
app.get("/vendor/qrcode.js", (req, res) => {
  res.sendFile(path.join(__dirname, "node_modules", "qrcode-generator", "dist", "qrcode.js"));
});

// ---------- Cover pictures ----------
// TV browsers often cannot load pictures straight from Apple or YouTube,
// so the TV asks this server to fetch them. Only these websites are allowed.
const IMAGE_HOSTS = [/\.mzstatic\.com$/, /^i\.ytimg\.com$/, /^i9\.ytimg\.com$/];

app.get("/img", async (req, res) => {
  try {
    const target = new URL(String(req.query.u || ""));
    const allowed = target.protocol === "https:" && IMAGE_HOSTS.some((rx) => rx.test(target.hostname));
    if (!allowed) return res.status(400).end();

    const upstream = await fetch(target, { redirect: "error", signal: AbortSignal.timeout(6000) });
    if (!upstream.ok) {
      console.log("Cover route problem: the image website answered with status", upstream.status);
      return res.status(502).end();
    }

    const type = upstream.headers.get("content-type") || "";
    if (!type.startsWith("image/")) return res.status(415).end();

    const data = Buffer.from(await upstream.arrayBuffer());
    if (data.length > 3 * 1024 * 1024) return res.status(413).end();

    res.set({ "Content-Type": type, "Cache-Control": "public, max-age=86400" });
    res.send(data);
  } catch (err) {
    console.log("Cover route problem:", err && err.message, err && err.cause ? "(" + (err.cause.code || err.cause.message) + ")" : "");
    res.status(502).end();
  }
});

// ---------- Song titles for the "Up next" list ----------
// Asks YouTube for the title of a video or playlist (the browser cannot do this itself)
const infoLimiter = makeLimiter(60, 10 * 60 * 1000); // 60 lookups per person per 10 minutes

app.get("/api/yt-info", async (req, res) => {
  const forwarded = req.headers["x-forwarded-for"];
  const ip = forwarded ? String(forwarded).split(",")[0].trim() : req.socket.remoteAddress;
  if (infoLimiter.blocked(ip)) return res.status(429).end();
  infoLimiter.add(ip);

  const v = String(req.query.v || "");
  const list = String(req.query.list || "");
  let pageUrl;
  if (/^[\w-]{11}$/.test(v)) pageUrl = "https://www.youtube.com/watch?v=" + v;
  else if (/^[\w-]{10,64}$/.test(list)) pageUrl = "https://www.youtube.com/playlist?list=" + list;
  else return res.status(400).end();

  try {
    const upstream = await fetch(
      "https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent(pageUrl),
      { redirect: "error", signal: AbortSignal.timeout(6000) }
    );
    if (!upstream.ok) {
      console.log("Title lookup problem: YouTube answered with status", upstream.status);
      return res.status(502).end();
    }
    const info = await upstream.json();
    res.set("Cache-Control", "public, max-age=3600");
    res.json({ title: String(info.title || ""), author: String(info.author_name || "") });
  } catch (err) {
    console.log("Title lookup problem:", err && err.message);
    res.status(502).end();
  }
});

// ---------- Protection against guessing room codes ----------

// Counts events per key (for example per person) inside a time window
function makeLimiter(limit, windowMs) {
  const hits = new Map();

  function current(key) {
    const entry = hits.get(key);
    if (!entry || Date.now() > entry.resetAt) return null;
    return entry;
  }

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (now > entry.resetAt) hits.delete(key);
    }
  }, 10 * 60 * 1000);
  timer.unref();

  return {
    blocked(key) {
      const entry = current(key);
      return !!entry && entry.count >= limit;
    },
    add(key) {
      const entry = current(key);
      if (entry) entry.count++;
      else hits.set(key, { count: 1, resetAt: Date.now() + windowMs });
    }
  };
}

const TEN_MINUTES = 10 * 60 * 1000;
const wrongCodeLimiter = makeLimiter(8, TEN_MINUTES);      // 8 wrong codes per person
const allWrongCodesLimiter = makeLimiter(300, TEN_MINUTES); // safety net for everyone together
const newRoomLimiter = makeLimiter(10, TEN_MINUTES);       // 10 new rooms per person

// The visitor's address. Render puts the real one in this header.
function clientIp(socket) {
  const forwarded = socket.handshake.headers["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return socket.handshake.address;
}

// Every socket in a room joins a channel named "room:482915" (for example)
const channel = (code) => "room:" + code;

// Tell everyone in the room how many TVs and remotes are connected
async function sendPresence(code) {
  const sockets = await io.in(channel(code)).fetchSockets();
  const presence = {
    tvs: sockets.filter((s) => s.data.role === "tv").length,
    remotes: sockets.filter((s) => s.data.role === "remote").length,
  };
  io.to(channel(code)).emit("presence", presence);
}

io.on("connection", (socket) => {
  // TV asks for a room. If it sends an old code that still exists, reuse it.
  socket.on("tv:join", (oldCode) => {
    let code = String(oldCode || "");

    if (!rooms.roomExists(code)) {
      const ip = clientIp(socket);
      if (newRoomLimiter.blocked(ip)) {
        return socket.emit("room:error", "Too many new rooms from this network. Please wait a few minutes.");
      }
      newRoomLimiter.add(ip);
      code = rooms.createRoom();
    }
    if (!code) return socket.emit("room:error", "Could not create a room");

    socket.data.role = "tv";
    socket.data.code = code;
    socket.join(channel(code));
    rooms.touchRoom(code);

    socket.emit("room:created", code);

    // If music was already playing, show it immediately
    const cached = rooms.getState(code);
    if (cached) socket.emit("state", cached);

    sendPresence(code);
  });

  // Remote enters the 6-digit code shown on the TV
  socket.on("remote:join", (code, reply) => {
    const answer = typeof reply === "function" ? reply : () => {};
    const ip = clientIp(socket);

    if (wrongCodeLimiter.blocked(ip) || allWrongCodesLimiter.blocked("all")) {
      return answer({ ok: false, error: "Too many wrong codes. Please wait a few minutes and try again." });
    }

    code = String(code || "").trim();
    if (!/^\d{6}$/.test(code) || !rooms.roomExists(code)) {
      wrongCodeLimiter.add(ip);
      allWrongCodesLimiter.add("all");
      return answer({ ok: false, error: "Room not found" });
    }

    socket.data.role = "remote";
    socket.data.code = code;
    socket.join(channel(code));
    rooms.touchRoom(code);

    answer({ ok: true });
    sendPresence(code);
  });

  // Remote sends the current track state, server saves it and passes it to the TV
  socket.on("remote:state", (state) => {
    if (socket.data.role !== "remote") return;
    const code = socket.data.code;
    if (!code || !state || typeof state !== "object" || Array.isArray(state)) return;

    state.roomId = code;
    if (!rooms.setState(code, state)) return;
    socket.to(channel(code)).emit("state", state);
  });

  // Lets each device measure its delay to the server
  socket.on("latency:ping", (reply) => {
    if (typeof reply === "function") reply();
  });

  socket.on("disconnect", () => {
    if (socket.data.code) sendPresence(socket.data.code);
  });
});

rooms.startCleanup();

// "0.0.0.0" lets other devices on your Wi-Fi (phone, TV) reach this server
server.listen(PORT, "0.0.0.0", () => {
  console.log("Server running!");
  console.log("  On this computer:  http://localhost:" + PORT);

  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === "IPv4" && !net.internal) {
        console.log("  On your Wi-Fi:     http://" + net.address + ":" + PORT);
      }
    }
  }
});
