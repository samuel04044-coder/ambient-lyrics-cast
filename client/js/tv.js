(function () {
  "use strict";

  // ---------- Connect to the server ----------
  var socket = io();

  function $(id) { return document.getElementById(id); }

  // ---------- Page elements ----------
  var pairingEl = $("pairing");
  var playerEl = $("player");
  var codeEl = $("room-code");
  var addressEl = $("remote-address");
  var coverEl = $("cover");
  var titleEl = $("title");
  var artistEl = $("artist");
  var progressEl = $("progress");
  var timeNowEl = $("time-now");
  var timeTotalEl = $("time-total");
  var noLyricsEl = $("no-lyrics");
  var lyricsEl = $("lyrics");
  var trackEl = $("lyrics-track");
  var auroraLayers = [$("aurora-a"), $("aurora-b")];
  var qrBoxEl = $("qr-box");
  var qrEl = $("qr");

  // ---------- Settings you can change ----------
  var LEAD_MS = 250; // move to the next lyric this many ms early, so the slide finishes on time

  // ---------- Optional modes (add to the address) ----------
  //   /tv?lite=1   stops the background from moving (for very weak TVs)
  //   /tv?debug=1  shows a small status line at the bottom left
  if (/[?&]lite=1/.test(location.search)) document.body.className += " lite";
  var debugEl = null;
  if (/[?&]debug=1/.test(location.search)) {
    debugEl = document.createElement("div");
    debugEl.id = "debug";
    document.body.appendChild(debugEl);
  }

  // ---------- Memory ----------
  var track = null;          // the latest state sent by the remote
  var receivedAt = 0;        // TV clock reading that the state's position belongs to
  var lastMsgAt = 0;         // when the last message arrived (for the debug line)
  var currentCover = null;   // which cover is shown right now
  var currentCode = null;
  var bgActive = 0;          // which of the two background layers is visible
  var lineEls = [];          // the lyric lines currently on screen
  var lyricsSignature = "";  // used to notice when the lyric text really changed
  var lastLyricIndex = -2;
  var forceInstant = true;   // jump (instead of slide) on the next lyric update
  var lastTimeText = "";
  var halfLatencyMs = 0;     // the TV's half of the trip to the server

  addressEl.textContent = location.protocol + "//" + location.host + "/remote";

  // A clock that only moves forward (falls back to Date.now on very old TVs)
  function now() {
    return (window.performance && performance.now) ? performance.now() : Date.now();
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function fmt(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var m = Math.floor(s / 60);
    s = s % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  // ---------- Measuring the delay to the server ----------
  function measureLatency() {
    var t0 = Date.now();
    socket.emit("latency:ping", function () {
      var half = (Date.now() - t0) / 2;
      halfLatencyMs = halfLatencyMs ? Math.round(halfLatencyMs * 0.6 + half * 0.4) : Math.round(half);
    });
  }
  setInterval(function () { if (socket.connected) measureLatency(); }, 5000);

  // ---------- Remember the room code so a page refresh keeps the same room ----------
  function getSavedCode() {
    try { return localStorage.getItem("roomCode") || ""; } catch (e) { return ""; }
  }
  function saveCode(code) {
    try { localStorage.setItem("roomCode", code); } catch (e) {}
  }

  // ---------- QR code on the pairing screen ----------
  // Scanning it opens the remote page with the room code already filled in
  function showQr(code) {
    if (typeof qrcode !== "function" || !/^\d{6}$/.test(code)) {
      qrBoxEl.classList.add("hidden");
      return;
    }
    try {
      var qr = qrcode(0, "M");
      qr.addData(location.origin + "/remote?room=" + code);
      qr.make();
      qrEl.src = qr.createDataURL(8);
      qrBoxEl.classList.remove("hidden");
    } catch (e) {
      qrBoxEl.classList.add("hidden");
    }
  }

  // ---------- Switch between pairing screen and player screen ----------
  function showPairing() {
    pairingEl.classList.remove("hidden");
    playerEl.classList.add("hidden");
  }
  function showPlayer() {
    pairingEl.classList.add("hidden");
    playerEl.classList.remove("hidden");
  }

  // =====================================================
  //  Moving background built from the cover colors
  // =====================================================

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var max = Math.max(r, g, b);
    var min = Math.min(r, g, b);
    var h = 0;
    var s = 0;
    var l = (max + min) / 2;
    if (max !== min) {
      var d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return { h: h, s: s, l: l };
  }

  function colorDistance(a, b) {
    var dr = a.r - b.r;
    var dg = a.g - b.g;
    var db = a.b - b.b;
    return Math.sqrt(dr * dr + dg * dg + db * db);
  }

  // Looks at a small copy of the cover and returns up to 3 main colors (as hue/saturation/lightness).
  // Throws an error if the browser does not allow reading this image.
  function extractColors(img) {
    var size = 32;
    var canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    var ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, size, size);
    var px = ctx.getImageData(0, 0, size, size).data;

    // Group similar pixels together. Colorful pixels count more than dull ones.
    var buckets = {};
    for (var i = 0; i < px.length; i += 4) {
      if (px[i + 3] < 125) continue;
      var r = px[i];
      var g = px[i + 1];
      var b = px[i + 2];
      var hsl = rgbToHsl(r, g, b);
      var weight = 0.3 + hsl.s * 3;
      if (hsl.l < 0.1 || hsl.l > 0.92) weight *= 0.15; // nearly black or white
      var key = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
      var bucket = buckets[key];
      if (!bucket) bucket = buckets[key] = { n: 0, r: 0, g: 0, b: 0 };
      bucket.n += weight;
      bucket.r += r * weight;
      bucket.g += g * weight;
      bucket.b += b * weight;
    }

    var list = [];
    for (var k in buckets) {
      if (Object.prototype.hasOwnProperty.call(buckets, k)) {
        var x = buckets[k];
        list.push({ n: x.n, r: x.r / x.n, g: x.g / x.n, b: x.b / x.n });
      }
    }
    if (list.length === 0) return null;
    list.sort(function (p, q) { return q.n - p.n; });

    // Take the biggest group, then colors that are clearly different from it
    var picked = [list[0]];
    for (var j = 1; j < list.length && picked.length < 3; j++) {
      var different = true;
      for (var m = 0; m < picked.length; m++) {
        if (colorDistance(list[j], picked[m]) < 90) different = false;
      }
      if (different) picked.push(list[j]);
    }

    var result = [];
    for (var n = 0; n < picked.length; n++) {
      result.push(rgbToHsl(picked[n].r, picked[n].g, picked[n].b));
    }
    return result;
  }

  function vivid(s) {
    return s < 0.12 ? s : clamp(s, 0.4, 0.85); // keep grey covers grey, make colors richer
  }

  function hslCss(h, s, l) {
    return "hsl(" + Math.round(h * 360) + "," + Math.round(s * 100) + "%," + Math.round(l * 100) + "%)";
  }

  // Turns the cover colors into two dark base colors and four glowing blob colors
  function buildPalette(colors) {
    var a = colors[0];
    var b = colors[1] || { h: (a.h + 0.07) % 1, s: a.s, l: a.l };
    var c = colors[2] || { h: (a.h + 0.93) % 1, s: a.s, l: a.l };
    return {
      base1: hslCss(a.h, vivid(a.s), clamp(a.l * 0.45, 0.07, 0.17)),
      base2: hslCss(b.h, vivid(b.s), clamp(b.l * 0.3, 0.04, 0.1)),
      blob1: hslCss(a.h, vivid(a.s), clamp(a.l, 0.32, 0.5)),
      blob2: hslCss(b.h, vivid(b.s), clamp(b.l, 0.3, 0.48)),
      blob3: hslCss(c.h, vivid(c.s), clamp(c.l, 0.3, 0.5)),
      blob4: hslCss((a.h + 0.06) % 1, vivid(a.s), clamp(a.l * 0.9, 0.28, 0.45))
    };
  }

  var FALLBACK_PALETTE = {
    base1: "hsl(240,18%,13%)",
    base2: "hsl(240,20%,6%)",
    blob1: "hsl(240,22%,28%)",
    blob2: "hsl(260,20%,24%)",
    blob3: "hsl(220,22%,26%)",
    blob4: "hsl(250,18%,22%)"
  };

  // Paints the colors on the hidden layer, then fades it in over the visible one
  function setBackground(p) {
    var next = 1 - bgActive;
    var layer = auroraLayers[next];
    layer.style.setProperty("--base1", p.base1);
    layer.style.setProperty("--base2", p.base2);
    layer.style.setProperty("--blob1", p.blob1);
    layer.style.setProperty("--blob2", p.blob2);
    layer.style.setProperty("--blob3", p.blob3);
    layer.style.setProperty("--blob4", p.blob4);
    layer.style.opacity = "1";
    auroraLayers[bgActive].style.opacity = "0";
    bgActive = next;
  }

  function updateBackground(url) {
    if (!url) {
      setBackground(FALLBACK_PALETTE);
      return;
    }
    // A separate copy of the image, loaded in a way that lets us read its colors
    var img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = function () {
      if (url !== currentCover) return; // a newer song already replaced this one
      var colors = null;
      try { colors = extractColors(img); } catch (e) { colors = null; }
      setBackground(colors ? buildPalette(colors) : FALLBACK_PALETTE);
    };
    img.onerror = function () {
      if (url !== currentCover) return;
      setBackground(FALLBACK_PALETTE);
    };
    img.src = url;
  }

  // =====================================================
  //  Lyrics
  // =====================================================

  // Current song position (the "drift-free clock").
  // The remote sends the position at one moment. Between updates the TV
  // keeps counting by itself using its own clock, so lyrics stay smooth.
  function getPosition() {
    if (!track) return 0;
    var pos = track.progressMs || 0;
    if (track.isPlaying) pos += now() - receivedAt;
    if (track.durationMs && pos > track.durationMs) pos = track.durationMs;
    return pos < 0 ? 0 : pos;
  }

  // Finds the last lyric line whose time has already passed (-1 if none yet)
  function findLyricIndex(lyrics, pos) {
    var low = 0;
    var high = lyrics.length - 1;
    var found = -1;
    while (low <= high) {
      var mid = (low + high) >> 1;
      if (lyrics[mid].timeMs <= pos) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found;
  }

  // Creates one element per lyric line inside the sliding column
  function buildLyrics(lyrics) {
    trackEl.innerHTML = "";
    lineEls = [];
    var fragment = document.createDocumentFragment();
    for (var i = 0; i < lyrics.length; i++) {
      var div = document.createElement("div");
      div.className = "line";
      div.textContent = lyrics[i].text || "\u266A";
      fragment.appendChild(div);
      lineEls.push(div);
    }
    trackEl.appendChild(fragment);
    lastLyricIndex = -2;
    forceInstant = true;
  }

  // Highlights one line and slides the column so that line sits in the middle
  function showLyricIndex(index, instant) {
    if (lineEls.length === 0) return;

    for (var i = 0; i < lineEls.length; i++) {
      var d = i - index;
      var cls = "line";
      if (d === 0) cls += " current";
      else if (d < 0 && d >= -3) cls += " past";
      else if (d > 0 && d <= 4) cls += " near";
      if (lineEls[i].className !== cls) lineEls[i].className = cls;
    }

    var focus = index < 0 ? 0 : index;
    var el = lineEls[focus];
    var shift = Math.round(lyricsEl.clientHeight / 2 - (el.offsetTop + el.offsetHeight / 2));
    var value = "translate3d(0," + shift + "px,0)";

    if (instant) trackEl.className = "instant";
    trackEl.style.webkitTransform = value;
    trackEl.style.transform = value;
    if (instant) {
      void trackEl.offsetHeight; // makes the browser apply the jump before animations return
      trackEl.className = "";
    }
  }

  // =====================================================
  //  Applying a new state from the remote
  // =====================================================

  function applyState(state) {
    track = state;

    // The position in this message is already a little old when it arrives:
    // add the phone's delay and the TV's delay to the server
    var delay = (state.latencyMs || 0) + halfLatencyMs;
    receivedAt = now() - clamp(delay, 0, 2000);
    lastMsgAt = now();

    if (state.coverUrl !== currentCover) {
      currentCover = state.coverUrl;
      coverEl.src = state.coverUrl || "";
      updateBackground(state.coverUrl);
    }
    titleEl.textContent = state.title || "";
    artistEl.textContent = state.artist || "";
    timeTotalEl.textContent = state.durationMs ? fmt(state.durationMs) : "";
    playerEl.classList.toggle("paused", !state.isPlaying);

    var lyrics = state.lyrics || [];
    var hasLyrics = lyrics.length > 0;
    lyricsEl.classList.toggle("hidden", !hasLyrics);
    noLyricsEl.classList.toggle("hidden", hasLyrics);

    // Only rebuild the lines when the words changed (not on every refresh)
    var signature = state.trackId + "|" + lyrics.length + "|" +
      (hasLyrics ? lyrics[0].text + "|" + lyrics[lyrics.length - 1].text : "");
    if (signature !== lyricsSignature) {
      lyricsSignature = signature;
      buildLyrics(lyrics);
    }

    showPlayer();
  }

  // ---------- Runs 10 times per second ----------
  function tick() {
    if (!track) return;
    var pos = getPosition();
    var total = track.durationMs || 0;

    progressEl.style.width = (total ? (pos / total) * 100 : 0) + "%";
    var text = fmt(pos);
    if (text !== lastTimeText) {
      lastTimeText = text;
      timeNowEl.textContent = text;
    }

    var lyrics = track.lyrics || [];
    var index = -1;
    if (lyrics.length > 0 && lineEls.length === lyrics.length) {
      var lyricPos = pos + LEAD_MS;
      index = findLyricIndex(lyrics, lyricPos);

      if (index !== lastLyricIndex || forceInstant) {
        var farJump = Math.abs(index - lastLyricIndex) > 6; // song skipped: do not slide across the whole song
        showLyricIndex(index, forceInstant || farJump);
        lastLyricIndex = index;
        forceInstant = false;
      }

      // Sweep the brightness across the current line as it is sung
      if (index >= 0) {
        var start = lyrics[index].timeMs;
        var gap = (lyrics[index + 1] ? lyrics[index + 1].timeMs : start + 6000) - start;
        var duration = Math.min(Math.max(gap * 0.85, 900), 7000);
        var p = clamp((lyricPos - start) / duration, 0, 1);
        lineEls[index].style.setProperty("--p", Math.round(p * 100) + "%");
      }
    }

    if (debugEl) {
      debugEl.textContent = "pos " + (pos / 1000).toFixed(1) + "s | line " + index + "/" + lyrics.length +
        " | " + (track.isPlaying ? "playing" : "paused") +
        " | last update " + ((now() - lastMsgAt) / 1000).toFixed(1) + "s ago" +
        " | delay " + Math.round((track.latencyMs || 0) + halfLatencyMs) + "ms";
    }
  }
  setInterval(tick, 100);

  // Re-snap the lyrics after resizing or after the tab becomes visible again
  window.addEventListener("resize", function () { forceInstant = true; });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) forceInstant = true;
  });

  // ---------- Messages from the server ----------
  // On first connect and after any reconnect, ask for a room
  socket.on("connect", function () {
    socket.emit("tv:join", getSavedCode());
    measureLatency();
  });

  socket.on("room:created", function (code) {
    if (currentCode !== null && code !== currentCode) {
      track = null;
      showPairing();
    }
    currentCode = code;
    saveCode(code);
    codeEl.textContent = code;
    showQr(code);
  });

  socket.on("room:error", function (message) {
    codeEl.textContent = "----";
    qrBoxEl.classList.add("hidden");
    addressEl.textContent = message;
  });

  socket.on("state", applyState);

  // Start with a calm neutral background until the first song arrives
  setBackground(FALLBACK_PALETTE);
})();