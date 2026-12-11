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
const io = new Server(server);

// Serve everything in the client folder (html, css, js)
app.use(express.static(CLIENT_DIR));

// Friendly page addresses: /tv and /remote
app.get("/tv", (req, res) => res.sendFile(path.join(CLIENT_DIR, "tv.html")));
app.get("/remote", (req, res) => res.sendFile(path.join(CLIENT_DIR, "remote.html")));

// Every socket in a room joins a channel named "room:4829" (for example)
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
    if (!rooms.roomExists(code)) code = rooms.createRoom();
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

  // Remote enters the 4-digit code shown on the TV
  socket.on("remote:join", (code, reply) => {
    code = String(code || "").trim();
    if (!rooms.roomExists(code)) {
      if (typeof reply === "function") reply({ ok: false, error: "Room not found" });
      return;
    }

    socket.data.role = "remote";
    socket.data.code = code;
    socket.join(channel(code));
    rooms.touchRoom(code);

    if (typeof reply === "function") reply({ ok: true });
    sendPresence(code);
  });

  // Remote sends the current track state, server saves it and passes it to the TV
  socket.on("remote:state", (state) => {
    if (socket.data.role !== "remote") return;
    const code = socket.data.code;
    if (!code || !state || typeof state !== "object") return;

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