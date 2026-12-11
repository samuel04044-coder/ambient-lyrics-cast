// Manages temporary 4-digit rooms that pair a TV with a remote.

const crypto = require("crypto");

const ROOM_TTL_MS = 6 * 60 * 60 * 1000;   // a room expires after 6 hours of no activity
const CLEANUP_EVERY_MS = 10 * 60 * 1000;  // check for expired rooms every 10 minutes

// Each room: { createdAt, lastActive, state }
const rooms = new Map();

function generateCode() {
  // Try random 4-digit codes until we find one that is not already used
  for (let i = 0; i < 1000; i++) {
    const code = String(crypto.randomInt(100000, 1000000)); // 6 digits, hard to guess
    if (!rooms.has(code)) return code;
  }
  return null; // practically impossible unless thousands of rooms are open
}

function createRoom() {
  const code = generateCode();
  if (!code) return null;
  const now = Date.now();
  rooms.set(code, { createdAt: now, lastActive: now, state: null });
  return code;
}

function roomExists(code) {
  return rooms.has(code);
}

function touchRoom(code) {
  const room = rooms.get(code);
  if (room) room.lastActive = Date.now();
}

// Save the latest track state so a TV that connects late can still get it
function setState(code, state) {
  const room = rooms.get(code);
  if (!room) return false;
  room.state = state;
  room.lastActive = Date.now();
  return true;
}

function getState(code) {
  const room = rooms.get(code);
  return room ? room.state : null;
}

function removeExpiredRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActive > ROOM_TTL_MS) rooms.delete(code);
  }
}

function startCleanup() {
  const timer = setInterval(removeExpiredRooms, CLEANUP_EVERY_MS);
  timer.unref(); // lets the server shut down cleanly
}

module.exports = {
  createRoom,
  roomExists,
  touchRoom,
  setState,
  getState,
  startCleanup,
};