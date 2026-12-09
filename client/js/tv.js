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
  var noLyricsEl = $("no-lyrics");
  var lyricsEl = $("lyrics");
  var trackEl = $("lyrics-track");
  var bgLayers = [$("bg-a"), $("bg-b")];

  // ---------- Settings you can change ----------
  var LEAD_MS = 250; // move to the next lyric this many ms early, so the slide finishes on time

  // ---------- Memory ----------
  var track = null;          // the latest state sent by the remote
  var receivedAt = 0;        // TV's own clock reading when that state arrived
  var currentCover = null;   // which cover is shown right now
  var currentCode = null;
  var bgActive = 0;          // which of the two background layers is visible
  var lineEls = [];          // the lyric lines currently on screen
  var lyricsSignature = "";  // used to notice when the lyric text really changed
  var lastLyricIndex = -2;
  var forceInstant = true;   // jump (instead of slide) on the next lyric update

  addressEl.textContent = location.protocol + "//" + location.host + "/remote";

  // A clock that only moves forward (falls back to Date.now on very old TVs)
  function now() {
    return (window.performance && performance.now) ? performance.now() : Date.now();
  }

  // ---------- Remember the room code so a page refresh keeps the same room ----------
  function getSavedCode() {
    try { return localStorage.getItem("roomCode") || ""; } catch (e) { return ""; }
  }
  function saveCode(code) {
    try { localStorage.setItem("roomCode", code); } catch (e) {}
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
  //  Gradient background from the cover colors
  // =====================================================

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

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

  function css(c, alpha) {
    return "hsla(" + Math.round(c.h * 360) + "," + Math.round(c.s * 100) + "%," +
      Math.round(c.l * 100) + "%," + (alpha === undefined ? 1 : alpha) + ")";
  }

  // Turns the cover colors into dark, rich gradient colors that keep white text readable
  function buildStyle(colors) {
    var a = colors[0];
    var b = colors[1] || { h: (a.h + 0.08) % 1, s: a.s, l: a.l };
    var c = colors[2] || b;
    return {
      c1: css({ h: a.h, s: vivid(a.s), l: clamp(a.l, 0.2, 0.38) }),
      c2: css({ h: b.h, s: vivid(b.s), l: clamp(b.l * 0.7, 0.1, 0.26) }),
      glow: css({ h: c.h, s: vivid(c.s), l: clamp(c.l, 0.34, 0.5) }, 0.55)
    };
  }

  var FALLBACK_STYLE = {
    c1: "hsl(240, 18%, 16%)",
    c2: "hsl(240, 20%, 7%)",
    glow: "hsla(240, 20%, 30%, 0.5)"
  };

  // Paints the gradient on the hidden layer, then fades it in over the visible one
  function setBackground(style) {
    var next = 1 - bgActive;
    bgLayers[next].style.background =
      "radial-gradient(circle at 22% 30%, " + style.glow + " 0%, rgba(0,0,0,0) 60%), " +
      "linear-gradient(135deg, " + style.c1 + " 0%, " + style.c2 + " 100%)";
    bgLayers[next].style.opacity = "1";
    bgLayers[bgActive].style.opacity = "0";
    bgActive = next;
  }

  function updateBackground(url) {
    if (!url) {
      setBackground(FALLBACK_STYLE);
      return;
    }
    // A separate copy of the image, loaded in a way that lets us read its colors
    var img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = function () {
      if (url !== currentCover) return; // a newer song already replaced this one
      var colors = null;
      try { colors = extractColors(img); } catch (e) { colors = null; }
      setBackground(colors ? buildStyle(colors) : FALLBACK_STYLE);
    };
    img.onerror = function () {
      if (url !== currentCover) return;
      setBackground(FALLBACK_STYLE);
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
    receivedAt = now();

    if (state.coverUrl !== currentCover) {
      currentCover = state.coverUrl;
      coverEl.src = state.coverUrl || "";
      updateBackground(state.coverUrl);
    }
    titleEl.textContent = state.title || "";
    artistEl.textContent = state.artist || "";

    var lyrics = state.lyrics || [];
    var hasLyrics = lyrics.length > 0;
    lyricsEl.classList.toggle("hidden", !hasLyrics);
    noLyricsEl.classList.toggle("hidden", hasLyrics);

    // Only rebuild the lines when the words changed (not on every 3-second refresh)
    var signature = state.trackId + "|" + lyrics.length + "|" +
      (hasLyrics ? lyrics[0].text + "|" + lyrics[lyrics.length - 1].text : "");
    if (signature !== lyricsSignature) {
      lyricsSignature = signature;
      buildLyrics(lyrics);
    }

    showPlayer();
  }

  // ---------- Runs about 7 times per second ----------
  function tick() {
    if (!track) return;
    var pos = getPosition();

    var pct = track.durationMs ? (pos / track.durationMs) * 100 : 0;
    progressEl.style.width = pct + "%";

    if (track.lyrics && track.lyrics.length > 0 && lineEls.length === track.lyrics.length) {
      var index = findLyricIndex(track.lyrics, pos + LEAD_MS);
      if (index !== lastLyricIndex || forceInstant) {
        var farJump = Math.abs(index - lastLyricIndex) > 6; // song skipped: do not slide across the whole song
        showLyricIndex(index, forceInstant || farJump);
        lastLyricIndex = index;
        forceInstant = false;
      }
    }
  }
  setInterval(tick, 150);

  window.addEventListener("resize", function () { forceInstant = true; });

  // ---------- Messages from the server ----------
  // On first connect and after any reconnect, ask for a room
  socket.on("connect", function () {
    socket.emit("tv:join", getSavedCode());
  });

  socket.on("room:created", function (code) {
    if (currentCode !== null && code !== currentCode) {
      track = null;
      showPairing();
    }
    currentCode = code;
    saveCode(code);
    codeEl.textContent = code;
  });

  socket.on("room:error", function (message) {
    codeEl.textContent = "----";
    addressEl.textContent = message;
  });

  socket.on("state", applyState);

  // Start with a calm neutral background until the first song arrives
  setBackground(FALLBACK_STYLE);
})();