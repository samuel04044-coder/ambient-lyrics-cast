(function () {
  "use strict";

  var socket = io();

  function $(id) { return document.getElementById(id); }

  // ---------- Page elements ----------
  var screens = {
    pair: $("screen-pair"),
    source: $("screen-source"),
    playing: $("screen-playing")
  };
  var codeInput = $("code-input");
  var pairStatus = $("pair-status");
  var sourceStatus = $("source-status");
  var clientIdInput = $("spotify-client-id");
  var npCover = $("np-cover");
  var npTitle = $("np-title");
  var npArtist = $("np-artist");
  var npLyricStatus = $("np-lyric-status");
  var demoControls = $("demo-controls");
  var playPauseBtn = $("demo-play-pause");
  var offsetValue = $("offset-value");

  // ---------- Small helpers ----------
  function load(key) {
    try { return localStorage.getItem(key) || ""; } catch (e) { return ""; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
  }
  function showScreen(name) {
    for (var key in screens) {
      screens[key].classList.toggle("hidden", key !== name);
    }
  }
  function setStatus(el, message, isError) {
    el.textContent = message || "";
    el.classList.toggle("error", !!isError);
  }

  // ---------- Memory ----------
  var roomCode = load("remoteRoomCode");
  var adapter = null;
  var latestState = null;     // newest state from the adapter
  var lastSent = null;        // what we last sent to the TV
  var lyricsCache = {};       // trackId -> lyric lines (for sources without lyrics)
  var lyricsLoading = {};
  var offsetMs = parseInt(load("lyricOffsetMs"), 10) || 0;
  var lastCover = null;
  var booted = false;

  var redirectUri = location.origin + "/remote";
  $("redirect-uri").textContent = redirectUri;
  clientIdInput.value = load("spotifyClientId");
  if (roomCode) codeInput.value = roomCode;

  // ---------- Sending state to the TV ----------
  // Builds the message for the TV: fresh progress + lyrics shifted by the timing offset
  function buildPayload(state) {
    var lyrics = state.lyrics;
    if (lyrics === null || lyrics === undefined) lyrics = lyricsCache[state.trackId] || [];

    var shifted = lyrics;
    if (offsetMs !== 0) {
      shifted = lyrics.map(function (line) {
        return { timeMs: line.timeMs + offsetMs, text: line.text };
      });
    }

    var nowMs = Date.now();
    var payload = {};
    for (var key in state) {
      if (Object.prototype.hasOwnProperty.call(state, key)) payload[key] = state[key];
    }
    // The state may be up to a second old, so move the position forward to "now"
    payload.progressMs = state.progressMs + (state.isPlaying ? nowMs - state.syncedAt : 0);
    payload.syncedAt = nowMs;
    payload.lyrics = shifted;
    return payload;
  }

  // Only send when something changed, plus a "heartbeat" every 3 seconds
  function shouldSend(state) {
    if (!lastSent) return true;
    if (state.trackId !== lastSent.trackId) return true;
    if (state.isPlaying !== lastSent.isPlaying) return true;

    var sinceLast = state.syncedAt - lastSent.syncedAt;
    if (sinceLast > 3000) return true;

    var expected = lastSent.progressMs + (state.isPlaying ? sinceLast : 0);
    if (Math.abs(state.progressMs - expected) > 1200) return true; // user skipped/seeked
    return false;
  }

  function push(state, force) {
    if (!roomCode || !state) return;
    if (force || shouldSend(state)) {
      socket.emit("remote:state", buildPayload(state));
      lastSent = {
        trackId: state.trackId,
        isPlaying: state.isPlaying,
        progressMs: state.progressMs,
        syncedAt: state.syncedAt
      };
    }
  }

  // ---------- Now playing display on the phone ----------
  function lyricStatusFor(state) {
    if (state.lyrics !== null && state.lyrics !== undefined) {
      return state.lyrics.length ? "Synced lyrics ready" : "No synced lyrics";
    }
    var cached = lyricsCache[state.trackId];
    if (cached === undefined) return "Searching lyrics...";
    return cached.length ? "Synced lyrics found" : "No synced lyrics found";
  }

  function updateNowPlaying(state) {
    npTitle.textContent = state.title || "Nothing playing";
    npArtist.textContent = state.artist || "";
    npLyricStatus.textContent = lyricStatusFor(state);
    if (state.coverUrl !== lastCover) {
      lastCover = state.coverUrl;
      npCover.src = state.coverUrl || "";
    }
    if (adapter && adapter.hasControls) {
      playPauseBtn.textContent = state.isPlaying ? "Pause" : "Play";
    }
  }

  // ---------- Receiving updates from the adapter ----------
  function handleUpdate(state) {
    latestState = state;

    // Source has no lyrics of its own: look them up once per song
    var id = state.trackId;
    if ((state.lyrics === null || state.lyrics === undefined) &&
        id && lyricsCache[id] === undefined && !lyricsLoading[id]) {
      lyricsLoading[id] = true;
      LyricsEngine.fetchLyrics(state).then(function (lines) {
        lyricsCache[id] = lines;
        delete lyricsLoading[id];
        if (latestState && latestState.trackId === id) {
          updateNowPlaying(latestState);
          push(latestState, true); // send again, now with lyrics
        }
      });
    }

    updateNowPlaying(state);
    push(state, false);
  }

  function handleError(message) {
    stopAdapter(false);
    showScreen("source");
    setStatus(sourceStatus, message || "Something went wrong.", true);
  }

  // ---------- Starting and stopping a music source ----------
  function stopAdapter(tellTv) {
    if (adapter) {
      if (tellTv && latestState) {
        latestState.isPlaying = false;
        latestState.syncedAt = Date.now();
        push(latestState, true);
      }
      adapter.stop();
    }
    adapter = null;
    latestState = null;
    lastSent = null;
  }

  function startAdapter(newAdapter) {
    if (!AdapterInterface.isValidAdapter(newAdapter)) {
      setStatus(sourceStatus, "That music source is not ready yet.", true);
      return;
    }
    stopAdapter(false);
    adapter = newAdapter;
    lastSent = null;
    lastCover = null;
    setStatus(sourceStatus, "");
    demoControls.classList.toggle("hidden", !adapter.hasControls);
    $("manual-card").classList.toggle("hidden", !adapter.supportsManualSearch);
    npTitle.textContent = "Starting...";
    npArtist.textContent = "";
    npLyricStatus.textContent = "";
    showScreen("playing");
    adapter.start(handleUpdate, handleError);
  }

  // ---------- Joining the TV's room ----------
  function joinRoom(code, auto) {
    socket.emit("remote:join", code, function (res) {
      if (res && res.ok) {
        roomCode = code;
        save("remoteRoomCode", code);
        $("connected-code").textContent = code;
        setStatus(pairStatus, "");
        lastSent = null;
        if (adapter) {
          showScreen("playing");
          if (latestState) push(latestState, true);
        } else {
          showScreen("source");
        }
        boot();
      } else {
        if (auto) {
          roomCode = "";
          save("remoteRoomCode", "");
          stopAdapter(false);
          setStatus(pairStatus, "The TV code changed. Please enter the new code.", true);
        } else {
          setStatus(pairStatus, (res && res.error) || "Could not connect", true);
        }
        showScreen("pair");
      }
    });
  }

  // Runs once after the first successful connection.
  // If we just came back from the Spotify login page, finish the login.
  function boot() {
    if (booted) return;
    booted = true;

    var returning = /[?&](code|error)=/.test(location.search);
    if (!returning) return;

    if (typeof createSpotifyAdapter !== "function") return;
    var spotify = createSpotifyAdapter(load("spotifyClientId"), redirectUri);
    setStatus(sourceStatus, "Finishing Spotify login...");
    spotify.handleRedirect()
      .then(function () {
        history.replaceState(null, "", location.pathname);
        startAdapter(spotify);
      })
      .catch(function (err) {
        history.replaceState(null, "", location.pathname);
        showScreen("source");
        setStatus(sourceStatus, (err && err.message) || "Spotify login failed.", true);
      });
  }

  socket.on("connect", function () {
    if (roomCode) joinRoom(roomCode, true);
  });

  // ---------- Buttons ----------
  $("connect-btn").addEventListener("click", function () {
    var code = codeInput.value.trim();
    if (!/^\d{4}$/.test(code)) {
      setStatus(pairStatus, "Please enter the 4-digit code from the TV.", true);
      return;
    }
    setStatus(pairStatus, "Connecting...");
    joinRoom(code, false);
  });

  $("src-demo").addEventListener("click", function () {
    startAdapter(createDemoAdapter());
  });

  $("src-spotify").addEventListener("click", function () {
    if (typeof createSpotifyAdapter !== "function") {
      setStatus(sourceStatus, "Spotify support is coming in the next step.", true);
      return;
    }
    var clientId = clientIdInput.value.trim();
    if (!clientId) {
      setStatus(sourceStatus, "Please paste your Spotify Client ID first.", true);
      return;
    }
    save("spotifyClientId", clientId);
    var spotify = createSpotifyAdapter(clientId, redirectUri);
    if (spotify.isLoggedIn()) {
      startAdapter(spotify);
    } else {
      setStatus(sourceStatus, "Opening Spotify login...");
      spotify.login();
    }
  });

  $("src-youtube").addEventListener("click", function () {
    if (typeof createYouTubeAdapter !== "function") {
      setStatus(sourceStatus, "YouTube support is not loaded. Check that youtubeAdapter.js is saved.", true);
      return;
    }
    var source = parseYouTubeLink($("yt-link").value);
    if (!source) {
      setStatus(sourceStatus, "That does not look like a YouTube link.", true);
      return;
    }
    startAdapter(createYouTubeAdapter(source));
  });

  $("manual-btn").addEventListener("click", function () {
    var text = $("manual-input").value.trim();
    if (!text || !adapter || !adapter.overrideInfo) return;
    var match = text.match(/^(.+?)\s[-\u2013\u2014]\s(.+)$/);
    adapter.overrideInfo(match ? match[1] : "", match ? match[2] : text);
  });

  $("src-apple").addEventListener("click", function () {
    if (typeof createAppleMusicAdapter !== "function") {
      setStatus(sourceStatus, "Apple Music support is coming soon.", true);
      return;
    }
    startAdapter(createAppleMusicAdapter());
  });

  $("stop-btn").addEventListener("click", function () {
    stopAdapter(true);
    showScreen("source");
  });

  playPauseBtn.addEventListener("click", function () {
    if (adapter && adapter.togglePlay) adapter.togglePlay();
  });
  $("demo-next").addEventListener("click", function () {
    if (adapter && adapter.next) adapter.next();
  });

  // ---------- Lyric timing offset ----------
  // "+" makes lyrics appear LATER. "-" makes them appear EARLIER.
  function showOffset() {
    var seconds = (offsetMs / 1000).toFixed(1);
    offsetValue.textContent = (offsetMs > 0 ? "+" : "") + seconds + "s";
  }
  function changeOffset(delta) {
    offsetMs = delta === 0 ? 0 : offsetMs + delta;
    save("lyricOffsetMs", String(offsetMs));
    showOffset();
    if (latestState) push(latestState, true);
  }
  $("offset-minus").addEventListener("click", function () { changeOffset(-500); });
  $("offset-plus").addEventListener("click", function () { changeOffset(500); });
  $("offset-reset").addEventListener("click", function () { changeOffset(0); });
  showOffset();
})();