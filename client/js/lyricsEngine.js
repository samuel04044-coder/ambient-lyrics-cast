(function (global) {
  "use strict";

  var BASE = "https://lrclib.net/api/";
  var cache = {};

  // Turns .lrc text into [{ timeMs, text }, ...]
  // An .lrc file looks like:  [01:23.45] Some lyric line
  function parseLrc(text) {
    var out = [];
    if (!text) return out;

    var lines = text.split(/\r?\n/);
    var stampRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var stamps = [];
      var m;
      stampRe.lastIndex = 0;

      // One line can have several timestamps, e.g. [00:12.00][00:45.00] Chorus
      while ((m = stampRe.exec(line)) !== null) {
        var minutes = parseInt(m[1], 10);
        var seconds = parseInt(m[2], 10);
        var fraction = m[3] ? parseInt((m[3] + "00").slice(0, 3), 10) : 0;
        stamps.push(minutes * 60000 + seconds * 1000 + fraction);
      }
      if (stamps.length === 0) continue;

      var textPart = line.replace(/\[[^\]]*\]/g, "").replace(/<[^>]*>/g, "").trim();
      for (var j = 0; j < stamps.length; j++) {
        out.push({ timeMs: stamps[j], text: textPart });
      }
    }

    out.sort(function (a, b) { return a.timeMs - b.timeMs; });
    return out;
  }

  function buildQuery(params) {
    var parts = [];
    for (var key in params) {
      if (Object.prototype.hasOwnProperty.call(params, key) && params[key]) {
        parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(params[key]));
      }
    }
    return parts.join("&");
  }

  // Fetch JSON, give up after 8 seconds, return null on any problem
  function getJson(url) {
    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, 8000);
    return fetch(url, controller ? { signal: controller.signal } : {})
      .then(function (res) {
        clearTimeout(timer);
        return res.ok ? res.json() : null;
      })
      .catch(function () {
        clearTimeout(timer);
        return null;
      });
  }

  // Removes things like " - Remastered 2011" or " (feat. X)" to improve matching
  function cleanTitle(title) {
    return (title || "").replace(/\s*[-(\[].*$/, "").trim() || title;
  }

  // Picks the search result whose length is closest to our song
  function pickBest(list, seconds, tolerance) {
    if (!list || !list.length) return null;
    var best = null;
    var bestDiff = Infinity;
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item.syncedLyrics) continue;
      var diff = seconds ? Math.abs((item.duration || 0) - seconds) : 0;
      if (diff < bestDiff) {
        best = item;
        bestDiff = diff;
      }
    }
    if (best && seconds && bestDiff > (tolerance || 10)) return null;
    return best ? best.syncedLyrics : null;
  }

  // info = { trackId, title, artist, album, durationMs }
  // Returns a Promise that gives an array of lyric lines (empty if none found)
  function fetchLyrics(info) {
    var key = (info.title || "") + "|" + (info.artist || "") + "|" + (info.durationMs || 0);
    if (cache[key]) return Promise.resolve(cache[key]);

    var seconds = Math.round((info.lookupDurationMs || info.durationMs || 0) / 1000);

    // Attempt 1: exact match
    var exactUrl = BASE + "get?" + buildQuery({
      track_name: info.title,
      artist_name: info.artist,
      album_name: info.album,
      duration: seconds
    });

    return getJson(exactUrl)
      .then(function (data) {
        if (data && data.syncedLyrics) return data.syncedLyrics;

        // Attempt 2: looser search
        var searchUrl = BASE + "search?" + buildQuery({
          track_name: cleanTitle(info.title),
          artist_name: info.artist
        });
        return getJson(searchUrl).then(function (list) {
          return pickBest(list, seconds, info.lyricsTolerance);
        });
      })
      .then(function (lrcText) {
        var lines = parseLrc(lrcText);
        if (lines.length > 0) cache[key] = lines;
        return lines;
      });
  }

  global.LyricsEngine = {
    fetchLyrics: fetchLyrics,
    parseLrc: parseLrc
  };
})(window); 