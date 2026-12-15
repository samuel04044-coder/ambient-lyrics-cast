(function (global) {
  "use strict";

  var ITUNES_URL = "https://itunes.apple.com/search?";

  // ---------- Reading a pasted YouTube link ----------
  function parseYouTubeLink(text) {
    text = (text || "").trim();
    if (!text) return null;
    if (!/^https?:\/\//i.test(text)) text = "https://" + text;

    var url;
    try { url = new URL(text); } catch (e) { return null; }

    var host = url.hostname.replace(/^www\./, "").replace(/^m\./, "");
    var videoId = "";
    var listId = url.searchParams.get("list") || "";

    if (host === "youtu.be") {
      videoId = url.pathname.slice(1).split("/")[0];
    } else if (host === "youtube.com" || host === "music.youtube.com" || host === "youtube-nocookie.com") {
      videoId = url.searchParams.get("v") || "";
      var m = url.pathname.match(/^\/(shorts|embed|live|v)\/([\w-]{11})/);
      if (!videoId && m) videoId = m[2];
    } else {
      return null;
    }

    if (videoId && !/^[\w-]{11}$/.test(videoId)) videoId = "";
    if (listId && !/^[\w-]+$/.test(listId)) listId = "";
    // Auto-generated "mix" playlists (they start with RD) cannot be embedded
    if (videoId && /^RD/.test(listId)) listId = "";

    if (!videoId && !listId) return null;
    return { videoId: videoId, listId: listId };
  }

  // ---------- Turning a video title into artist + song ----------
  function cleanName(text) {
    return (text || "")
      .replace(/[\(\[][^\)\]]*(official|lyric|video|audio|visuali[sz]er|remaster|hd|4k|mv)[^\)\]]*[\)\]]/gi, " ")
      .replace(/[\(\[]\s*(feat\.?|ft\.?|featuring)[^\)\]]*[\)\]]/gi, " ")
      .replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, " ")
      .replace(/\s*\|.*$/, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function cleanChannel(name) {
    return (name || "")
      .replace(/\s*-\s*Topic$/i, "")
      .replace(/\s*VEVO$/i, "")
      .replace(/\s*Official$/i, "")
      .trim();
  }

  // "Artist - Song (Official Video)" becomes { artist, title }
  function parseVideoTitle(videoTitle, channel) {
    var clean = cleanName(videoTitle);
    var artist = cleanChannel(channel);
    var song = clean;
    var split = false;

    var m = clean.match(/^(.+?)\s[-\u2013\u2014]\s(.+)$/);
    if (m) {
      artist = m[1].trim();
      song = m[2].trim();
      split = true;
    }
    song = song.replace(/^["'\u201C\u201D\u2018\u2019]+|["'\u201C\u201D\u2018\u2019]+$/g, "").trim();
    return { artist: artist, title: song || clean || videoTitle || "", split: split };
  }

  // ---------- Looking up the real album cover (iTunes search, free, no key) ----------
  var NON_WORD;
  try { NON_WORD = new RegExp("[^\\p{L}\\p{N}]+", "gu"); } catch (e) { NON_WORD = /[^a-z0-9]+/g; }

  function norm(text) {
    return (text || "").toLowerCase().replace(NON_WORD, " ").trim();
  }

  function sameish(a, b) {
    if (!a || !b) return false;
    return a.indexOf(b) !== -1 || b.indexOf(a) !== -1;
  }

  function lookupItunes(artist, title) {
    if (!title) return Promise.resolve(null);

    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = setTimeout(function () { if (controller) controller.abort(); }, 3000);
    var url = ITUNES_URL + "media=music&entity=song&limit=8&term=" +
      encodeURIComponent((artist + " " + title).trim());

    return fetch(url, controller ? { signal: controller.signal } : {})
      .then(function (res) {
        clearTimeout(timer);
        return res.ok ? res.json() : null;
      })
      .then(function (data) {
        if (!data || !data.results) return null;
        var wantTitle = norm(title);
        var wantArtist = norm(artist);

        for (var i = 0; i < data.results.length; i++) {
          var r = data.results[i];
          var gotTitle = norm(r.trackName);
          var gotArtist = norm(r.artistName);
          var titleOk = sameish(gotTitle, wantTitle);
          var artistOk = !wantArtist ||
            sameish(gotArtist, wantArtist) ||
            wantArtist.split(" ")[0] === gotArtist.split(" ")[0];

          if (titleOk && artistOk) {
            return {
              title: r.trackName,
              artist: r.artistName,
              album: r.collectionName || "",
              coverUrl: (r.artworkUrl100 || "").replace("100x100bb", "600x600bb"),
              durationMs: r.trackTimeMillis || 0
            };
          }
        }
        return null;
      })
      .catch(function () {
        clearTimeout(timer);
        return null;
      });
  }

  // If "Artist - Song" gave no match, the video may actually be "Song - Artist", so try swapped
  function lookupWithSwap(parsed) {
    return lookupItunes(parsed.artist, parsed.title).then(function (hit) {
      if (hit || !parsed.split) return hit;
      return lookupItunes(parsed.title, parsed.artist);
    });
  }

  // ---------- Loading YouTube's player code (once) ----------
  var apiPromise = null;
  function loadApi() {
    if (global.YT && global.YT.Player) return Promise.resolve();
    if (apiPromise) return apiPromise;

    apiPromise = new Promise(function (resolve, reject) {
      var previous = global.onYouTubeIframeAPIReady;
      global.onYouTubeIframeAPIReady = function () {
        if (typeof previous === "function") previous();
        resolve();
      };
      var tag = document.createElement("script");
      tag.src = "https://www.youtube.com/iframe_api";
      tag.onerror = function () {
        apiPromise = null;
        reject(new Error("Could not load the YouTube player."));
      };
      document.head.appendChild(tag);
    });
    return apiPromise;
  }

  function errorMessage(code) {
    if (code === 101 || code === 150) return "The owner of this video does not allow it to play outside YouTube. Try another link.";
    if (code === 100) return "This video was not found or is private.";
    if (code === 2) return "That YouTube link is not valid.";
    return "YouTube could not play this video (error " + code + ").";
  }

  function createYouTubeAdapter(initialSource) {
    var source = initialSource;
    var player = null;
    var ready = false;
    var running = false;
    var timer = null;
    var onUpdate = null;
    var onError = null;
    var onEnded = null;

    var currentVideoId = "";
    var meta = null;
    var resolving = false;
    var resolveToken = 0;
    var override = null;
    var overrideCount = 0;
    var holdUntil = 0;        // after a seek, wait until the player reports the new position
    var endedFor = "";        // the video we already reported as finished
    var waitingFor = "";      // after loading another song, ignore the old one until it changes
    var waitUntil = 0;

    // ---------- Working out the song details for the current video ----------
    function beginResolve(data) {
      resolving = true;
      var token = ++resolveToken;
      var videoId = data.video_id;
      var parsed = override || parseVideoTitle(data.title, data.author);

      lookupWithSwap(parsed).then(function (hit) {
        if (token !== resolveToken || !running) return; // a newer lookup replaced this one
        var thumbnail = "https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg";
        meta = {
          trackId: videoId + "#" + overrideCount,
          title: hit ? hit.title : parsed.title,
          artist: hit ? hit.artist : parsed.artist,
          album: hit ? hit.album : "",
          coverUrl: (hit && hit.coverUrl) ? hit.coverUrl : thumbnail,
          lookupDurationMs: hit ? hit.durationMs : 0
        };
        resolving = false;
        emit();
      });
    }

    function emit() {
      if (!running || !player || !meta || !onUpdate) return;
      onUpdate(AdapterInterface.createTrackState({
        isPlaying: player.getPlayerState() === 1,
        trackId: meta.trackId,
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        coverUrl: meta.coverUrl,
        durationMs: Math.round((player.getDuration() || 0) * 1000),
        progressMs: Math.round((player.getCurrentTime() || 0) * 1000),
        syncedAt: Date.now(),
        lyrics: null,                        // remote.js looks the lyrics up
        lookupDurationMs: meta.lookupDurationMs, // used only for finding lyrics
        lyricsTolerance: 30                  // videos often differ from the album length
      }));
    }

    // Runs every second, and right away when the player changes state
    function tick() {
      if (!running || !player || !ready || typeof player.getVideoData !== "function") return;
      if (Date.now() < holdUntil) return; // a seek is in progress
      var data = player.getVideoData() || {};
      if (!data.video_id) return;

      // Another song was just loaded: do not report the old one again while the player switches
      if (waitingFor && data.video_id === waitingFor && Date.now() < waitUntil) return;
      waitingFor = "";

      if (data.video_id !== currentVideoId) {
        currentVideoId = data.video_id;
        override = null;
        meta = null;
        endedFor = "";
        beginResolve(data);
        return;
      }
      if (resolving || !meta) return;
      emit();
    }

    function fail(message) {
      stop();
      if (onError) onError(message);
    }

    // The video finished. For a playlist, only report it when the last song is over.
    function handleEnded() {
      if (!onEnded || !running || !player) return;
      if (endedFor === currentVideoId) return;
      if (source.listId) {
        try {
          var list = player.getPlaylist ? player.getPlaylist() : null;
          var index = player.getPlaylistIndex ? player.getPlaylistIndex() : -1;
          if (list && list.length && index >= 0 && index < list.length - 1) return; // more songs are coming
        } catch (e) {}
      }
      endedFor = currentVideoId;
      onEnded();
    }

    // ---------- Creating the player ----------
    function createPlayer() {
      var host = document.getElementById("yt-host");
      if (!host) { fail("The player area is missing from the page."); return; }
      host.innerHTML = '<div id="yt-player"></div>';

      var vars = { playsinline: 1, autoplay: 1, rel: 0, modestbranding: 1 };
      var config = {
        width: "100%",
        height: "100%",
        playerVars: vars,
        events: {
          onReady: function () {
            ready = true;
            try { player.playVideo(); } catch (e) {}
            tick();
          },
          onStateChange: function (event) {
            if (event && event.data === 0) handleEnded();
            tick();
          },
          onError: function (event) {
            if (source.listId && player && player.nextVideo) {
              player.nextVideo(); // skip a video that cannot be played
              return;
            }
            fail(errorMessage(event && event.data));
          }
        }
      };

      if (source.videoId) {
        config.videoId = source.videoId;
        if (source.listId) vars.list = source.listId;
      } else {
        vars.listType = "playlist";
        vars.list = source.listId;
      }

      player = new YT.Player("yt-player", config);
    }

    // ---------- Functions the remote page uses ----------
    function start(updateCallback, errorCallback, endedCallback) {
      onUpdate = updateCallback;
      onError = errorCallback;
      onEnded = endedCallback || null;
      running = true;

      loadApi().then(function () {
        if (!running) return;
        createPlayer();
        timer = setInterval(tick, 1000);
      }).catch(function (err) {
        fail(err.message || "Could not load the YouTube player.");
      });
    }

    function stop() {
      running = false;
      if (timer) clearInterval(timer);
      timer = null;
      try { if (player && player.destroy) player.destroy(); } catch (e) {}
      player = null;
      ready = false;
      var host = document.getElementById("yt-host");
      if (host) host.innerHTML = "";
    }

    function togglePlay() {
      if (!player || !ready) return;
      if (player.getPlayerState() === 1) player.pauseVideo();
      else player.playVideo();
    }

    function next() {
      if (player && ready && player.nextVideo) player.nextVideo();
    }

    // Jump to another position (in milliseconds)
    function seek(ms) {
      if (!player || !ready) return;
      player.seekTo(Math.max(0, ms) / 1000, true);
      holdUntil = Date.now() + 900;      // the player needs a moment to report the new position
      setTimeout(tick, 950);
    }

    // Play another link in the same player (keeps playing without a new tap on phones)
    function load(newSource) {
      if (!player || !ready || !newSource) return;
      source = newSource;
      override = null;
      waitingFor = currentVideoId;
      waitUntil = Date.now() + 8000;
      currentVideoId = "";
      meta = null;
      resolving = false;
      resolveToken++;                    // forget any lookup still running for the old song
      endedFor = "";
      holdUntil = 0;
      if (newSource.videoId) player.loadVideoById(newSource.videoId);
      else player.loadPlaylist({ listType: "playlist", list: newSource.listId });
    }

    // Lets the person type the real artist and song if the automatic guess was wrong
    function overrideInfo(artist, title) {
      if (!player || !ready) return;
      override = { artist: artist, title: title, split: false };
      overrideCount++;
      beginResolve(player.getVideoData() || {});
    }

    return {
      name: "youtube",
      hasControls: true,
      supportsManualSearch: true,
      supportsQueue: true,
      start: start,
      stop: stop,
      togglePlay: togglePlay,
      next: next,
      seek: seek,
      load: load,
      overrideInfo: overrideInfo
    };
  }

  global.parseYouTubeLink = parseYouTubeLink;
  global.createYouTubeAdapter = createYouTubeAdapter;
})(window);
