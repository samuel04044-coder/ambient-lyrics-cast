(function () {
  "use strict";

  // ---------- Optional modes (add to the address) ----------
  //   /tv?motion=1  slowly moving background and fancier lyric effects (needs a fast TV or computer)
  //   /tv?debug=1   shows a small status line at the bottom left (helps to find problems)
  var motion = /[?&]motion=1/.test(location.search);
  var debugOn = /[?&]debug=1/.test(location.search);
  var lastError = "";

  if (debugOn) {
    window.onerror = function (message, source, line) {
      lastError = String(message) + " (line " + line + ")";
    };
  }
  if (motion) document.body.className += " motion";

  function $(id) { return document.getElementById(id); }

  // ---------- Page elements ----------
  var pairingEl = $("pairing");
  var playerEl = $("player");
  var codeEl = $("room-code");
  var addressEl = $("remote-address");
  var qrBoxEl = $("qr-box");
  var qrEl = $("qr");
  var coverEl = $("cover");
  var coverLetterEl = $("cover-letter");
  var titleEl = $("title");
  var artistEl = $("artist");
  var progressEl = $("progress");
  var timeNowEl = $("time-now");
  var timeTotalEl = $("time-total");
  var noLyricsEl = $("no-lyrics");
  var lyricsEl = $("lyrics");
  var trackEl = $("lyrics-track");
  var bgLayers = [$("bg-a"), $("bg-b")];
  var bannerEl = $("connection-banner");

  addressEl.textContent = location.protocol + "//" + location.host + "/remote";

  if (typeof io !== "function") {
    addressEl.textContent = "The connection library did not load. Please reload this page.";
    return;
  }

  // ---------- Connect to the server ----------
  var socket = io();

  // ---------- Settings you can change ----------
  var LEAD_MS = 500; // move to the next lyric this many ms early, so the highlight is not late

  // ---------- Memory ----------
  var track = null;          // the latest state sent by the remote
  var receivedAt = 0;        // TV clock reading that the state's position belongs to
  var lastMsgAt = 0;         // when the last message arrived (for the debug line)
  var currentCover = null;   // which cover is shown right now
  var coverStage = 0;        // 0 = loading through our server, 1 = loading directly
  var coverStatus = "none";
  var currentCode = null;
  var bgActive = 0;          // which of the two background layers is visible
  var lineEls = [];          // the lyric lines currently on screen
  var lyricsSignature = "";  // used to notice when the lyric text really changed
  var lastLyricIndex = -2;
  var forceInstant = true;   // jump (instead of slide) on the next lyric update
  var lastSecond = -1;
  var halfLatencyMs = 0;     // the TV's half of the trip to the server

  // ---------- Small helpers that work on very old browsers ----------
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

  function setClass(el, name, on) {
    var has = (" " + el.className + " ").indexOf(" " + name + " ") !== -1;
    if (on && !has) {
      el.className = el.className ? el.className + " " + name : name;
    } else if (!on && has) {
      el.className = (" " + el.className + " ").replace(" " + name + " ", " ").replace(/^\s+|\s+$/g, "");
    }
  }

  // Cover pictures come through our own server first: TV browsers often cannot
  // load pictures straight from other websites
  function proxied(url) {
    if (/^https?:\/\//i.test(url)) return "/img?u=" + encodeURIComponent(url);
    return url;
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
      setClass(qrBoxEl, "hidden", true);
      return;
    }
    try {
      var qr = qrcode(0, "M");
      qr.addData(location.origin + "/remote?room=" + code);
      qr.make();
      qrEl.src = qr.createDataURL(8);
      setClass(qrBoxEl, "hidden", false);
    } catch (e) {
      setClass(qrBoxEl, "hidden", true);
    }
  }

  // ---------- Switch between pairing screen and player screen ----------
  function showPairing() {
    setClass(pairingEl, "hidden", false);
    setClass(playerEl, "hidden", true);
  }
  function showPlayer() {
    setClass(pairingEl, "hidden", true);
    setClass(playerEl, "hidden", false);
  }

  // =====================================================
  //  Background built from the cover colors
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
    var size = 24;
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

  // A color as plain text, in a solid version and a fully see-through version
  function mk(h, s, l) {
    var base = Math.round(h * 360) + "," + Math.round(s * 100) + "%," + Math.round(l * 100) + "%";
    return { on: "hsla(" + base + ",1)", off: "hsla(" + base + ",0)", solid: "hsl(" + base + ")" };
  }

  // Turns the cover colors into two dark base colors and three soft glows
  function buildPalette(colors) {
    var a = colors[0];
    var b = colors[1] || { h: (a.h + 0.07) % 1, s: a.s, l: a.l };
    var c = colors[2] || { h: (a.h + 0.93) % 1, s: a.s, l: a.l };
    return {
      base1: mk(a.h, vivid(a.s), clamp(a.l * 0.45, 0.07, 0.17)),
      base2: mk(b.h, vivid(b.s), clamp(b.l * 0.3, 0.04, 0.1)),
      glow1: mk(a.h, vivid(a.s), clamp(a.l, 0.3, 0.44)),
      glow2: mk(b.h, vivid(b.s), clamp(b.l, 0.28, 0.42)),
      glow3: mk(c.h, vivid(c.s), clamp(c.l, 0.28, 0.44))
    };
  }

  var FALLBACK_PALETTE = {
    base1: mk(0.667, 0.18, 0.13),
    base2: mk(0.667, 0.2, 0.06),
    glow1: mk(0.667, 0.22, 0.26),
    glow2: mk(0.72, 0.2, 0.22),
    glow3: mk(0.62, 0.22, 0.24)
  };

  // Paints a layer with the colors (written out directly, no CSS variables)
  function paint(layer, p) {
    layer.style.backgroundColor = p.base1.solid;
    layer.style.backgroundImage =
      "radial-gradient(circle at 20% 25%, " + p.glow1.on + " 0%, " + p.glow1.off + " 60%), " +
      "radial-gradient(circle at 85% 80%, " + p.glow2.on + " 0%, " + p.glow2.off + " 65%), " +
      "radial-gradient(circle at 82% 12%, " + p.glow3.on + " 0%, " + p.glow3.off + " 55%), " +
      "linear-gradient(135deg, " + p.base1.solid + " 0%, " + p.base2.solid + " 100%)";
  }

  // Paints the hidden layer, then fades it in over the visible one
  function setBackground(p) {
    var next = 1 - bgActive;
    paint(bgLayers[next], p);
    bgLayers[next].style.opacity = "1";
    bgLayers[bgActive].style.opacity = "0";
    bgActive = next;
  }

  // Reads the cover colors: first through our server, then directly
  function updateBackground(url) {
    if (!url) {
      setBackground(FALLBACK_PALETTE);
      return;
    }
    var attempts = /^https?:\/\//i.test(url) ? [proxied(url), url] : [url];

    function tryNext(i) {
      if (url !== currentCover) return; // a newer song already replaced this one
      if (i >= attempts.length) {
        setBackground(FALLBACK_PALETTE);
        return;
      }
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () {
        if (url !== currentCover) return;
        var colors = null;
        try { colors = extractColors(img); } catch (e) { colors = null; }
        if (colors) setBackground(buildPalette(colors));
        else tryNext(i + 1);
      };
      img.onerror = function () { tryNext(i + 1); };
      img.src = attempts[i];
    }
    tryNext(0);
  }

  // =====================================================
  //  Cover picture
  // =====================================================

  function showCover(url) {
    coverStage = 0;
    coverStatus = url ? "loading" : "none";
    coverEl.style.visibility = "visible";
    coverLetterEl.style.display = "none";
    coverEl.src = url ? proxied(url) : "";
  }

  coverEl.onload = function () {
    coverStatus = coverStage === 0 ? "ok (through server)" : "ok (direct)";
    coverLetterEl.style.display = "none";
  };

  // If the picture fails: try loading it directly, and if that fails too show the first letter
  coverEl.onerror = function () {
    if (!currentCover) return;
    if (coverStage === 0 && /^https?:\/\//i.test(currentCover)) {
      coverStage = 1;
      coverEl.src = currentCover;
      return;
    }
    coverStatus = "failed";
    coverEl.style.visibility = "hidden";
    coverLetterEl.style.display = "block";
  };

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
    lastSecond = -1; // refresh the time and progress bar on the next tick

    if (state.coverUrl !== currentCover) {
      currentCover = state.coverUrl;
      showCover(state.coverUrl);
      updateBackground(state.coverUrl);
    }
    titleEl.textContent = state.title || "";
    artistEl.textContent = state.artist || "";
    coverLetterEl.textContent = (state.title || "").charAt(0).toUpperCase();
    timeTotalEl.textContent = state.durationMs ? fmt(state.durationMs) : "";
    setClass(playerEl, "paused", !state.isPlaying);

    var lyrics = state.lyrics || [];
    var hasLyrics = lyrics.length > 0;
    setClass(lyricsEl, "hidden", !hasLyrics);
    setClass(noLyricsEl, "hidden", hasLyrics);

    // Only rebuild the lines when the words changed (not on every refresh)
    var signature = state.trackId + "|" + lyrics.length + "|" +
      (hasLyrics ? lyrics[0].text + "|" + lyrics[lyrics.length - 1].text : "");
    if (signature !== lyricsSignature) {
      lyricsSignature = signature;
      buildLyrics(lyrics);
    }

    showPlayer();
  }

  // ---------- Runs a few times per second ----------
  function tick() {
    if (!track) return;
    var pos = getPosition();
    var total = track.durationMs || 0;

    // The time and the progress bar only change once per second
    var sec = Math.floor(pos / 1000);
    if (sec !== lastSecond) {
      lastSecond = sec;
      timeNowEl.textContent = fmt(pos);
      progressEl.style.width = (total ? clamp((pos / total) * 100, 0, 100) : 0) + "%";
    }

    var lyrics = track.lyrics || [];
    if (lyrics.length > 0 && lineEls.length === lyrics.length) {
      var index = findLyricIndex(lyrics, pos + LEAD_MS);
      if (index !== lastLyricIndex || forceInstant) {
        var farJump = Math.abs(index - lastLyricIndex) > 6; // song skipped: do not slide across the whole song
        showLyricIndex(index, forceInstant || farJump);
        lastLyricIndex = index;
        forceInstant = false;
      }
    }
  }
  setInterval(tick, motion ? 100 : 250);

  // ---------- Keep the screen awake ----------
  // Works only in browsers that support it; many TV browsers do not.
  var wakeLock = null;
  function keepAwake() {
    if (!navigator.wakeLock || wakeLock) return;
    try {
      navigator.wakeLock.request("screen").then(function (lock) {
        wakeLock = lock;
        lock.addEventListener("release", function () { wakeLock = null; });
      }).catch(function () {});
    } catch (e) {}
  }
  keepAwake();

  // ---------- Debug line ----------
  if (debugOn) {
    var debugEl = document.createElement("div");
    debugEl.id = "debug";
    document.body.appendChild(debugEl);
    var varsOk = !!(window.CSS && CSS.supports && CSS.supports("--a", "0"));

    setInterval(function () {
      var pos = getPosition();
      var lyrics = track && track.lyrics ? track.lyrics.length : 0;
      debugEl.textContent =
        "pos " + (pos / 1000).toFixed(1) + "s | line " + lastLyricIndex + "/" + lyrics +
        " | " + (track && track.isPlaying ? "playing" : "paused") +
        " | update " + (track ? ((now() - lastMsgAt) / 1000).toFixed(1) : "-") + "s ago" +
        " | delay " + Math.round((track ? track.latencyMs || 0 : 0) + halfLatencyMs) + "ms\n" +
        "cover: " + coverStatus + " | motion: " + (motion ? "on" : "off") +
        " | css variables: " + (varsOk ? "yes" : "no") +
        " | keep-awake: " + (wakeLock ? "on" : (navigator.wakeLock ? "off" : "not supported")) + "\n" +
        "error: " + (lastError || "none") + "\n" +
        (navigator.userAgent || "").slice(0, 110);
    }, 500);
  }

  // Re-snap the lyrics after resizing or after the tab becomes visible again
  window.addEventListener("resize", function () { forceInstant = true; });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) { forceInstant = true; keepAwake(); }
  });

  // ---------- Messages from the server ----------
  // On first connect and after any reconnect, ask for a room
  socket.on("disconnect", function () { setClass(bannerEl, "hidden", false); });
  socket.on("connect_error", function () { setClass(bannerEl, "hidden", false); });

  socket.on("connect", function () {
    setClass(bannerEl, "hidden", true);
    socket.emit("tv:join", getSavedCode());
    measureLatency();
    keepAwake();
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
    codeEl.textContent = "------";
    setClass(qrBoxEl, "hidden", true);
    addressEl.textContent = message;
  });

  socket.on("state", applyState);

  // Start with a calm neutral background until the first song arrives
  setBackground(FALLBACK_PALETTE);
})();
