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
  var roomPill = $("room-pill");
  var connectedCode = $("connected-code");
  var codeInput = $("code-input");
  var pairStatus = $("pair-status");
  var sourceStatus = $("source-status");
  var clientIdInput = $("spotify-client-id");
  var npCover = $("np-cover");
  var npTitle = $("np-title");
  var npArtist = $("np-artist");
  var npLyricStatus = $("np-lyric-status");
  var npBar = $("np-bar");
  var npTimeNow = $("np-time-now");
  var npTimeTotal = $("np-time-total");
  var demoControls = $("demo-controls");
  var playPauseBtn = $("demo-play-pause");
  var offsetValue = $("offset-value");
  var seekBar = $("np-seek");
  var barWrap = $("np-bar-wrap");
  var banner = $("connection-banner");
  var queueCard = $("queue-card");
  var queueList = $("queue-list");
  var queueEmpty = $("queue-empty");
  var queueStatus = $("queue-status");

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
    roomPill.classList.toggle("hidden", name === "pair");
  }
  function setStatus(el, message, isError) {
    el.textContent = message || "";
    el.classList.toggle("error", !!isError);
  }
  function fmt(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var m = Math.floor(s / 60);
    s = s % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  // ---------- Memory ----------
  var roomCode = load("remoteRoomCode");
  var adapter = null;
  var latestState = null;     // newest state from the adapter
  var lastSent = null;        // what we last sent to the TV
  var lyricsCache = {};       // trackId -> lyric lines (for sources without lyrics)
  var lyricsLoading = {};
  var offsets = {};           // saved timing adjustment for each song (trackId -> ms)
  try { offsets = JSON.parse(load("lyricOffsets") || "{}") || {}; } catch (e) { offsets = {}; }
  var offsetMs = 0;           // adjustment for the song that is playing now
  var offsetTrackId = "";
  var lastCover = null;
  var booted = false;
  var seeking = false;        // true while the seek slider is being dragged
  var queue = [];             // "Up next": [{ source: { videoId, listId }, title }]
  var endedIdle = false;      // the song ended and nothing was queued

  var redirectUri = location.origin + "/remote";
  $("redirect-uri").textContent = redirectUri;
  clientIdInput.value = load("spotifyClientId");
  if (roomCode) codeInput.value = roomCode;

  // Spotify login only works on the computer running the server, opened as 127.0.0.1
  if (location.hostname === "127.0.0.1") $("spotify-card").classList.remove("hidden");

  // Opened from the TV's QR code: /remote?room=123456
  var roomFromLink = (location.search.match(/[?&]room=(\d{6})/) || [])[1] || "";
  if (roomFromLink) {
    codeInput.value = roomFromLink;
    roomCode = ""; // do not reuse an older saved room
    history.replaceState(null, "", location.pathname);
  }

  // ---------- Measuring the delay to the server ----------
  var halfLatencyMs = 0;
  function measureLatency() {
    var t0 = Date.now();
    socket.emit("latency:ping", function () {
      var half = (Date.now() - t0) / 2;
      halfLatencyMs = halfLatencyMs ? Math.round(halfLatencyMs * 0.6 + half * 0.4) : Math.round(half);
    });
  }
  socket.on("connect", measureLatency);
  setInterval(function () { if (socket.connected) measureLatency(); }, 5000);

  // ---------- Keeping the phone awake while music plays ----------
  var wakeLock = null;
  function keepAwake() {
    if (!navigator.wakeLock || wakeLock) return;
    navigator.wakeLock.request("screen").then(function (lock) {
      wakeLock = lock;
      lock.addEventListener("release", function () { wakeLock = null; });
    }).catch(function () {});
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") return;
    if (adapter) keepAwake();
    if (latestState) push(latestState, true); // tell the TV the exact position again
  });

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
    payload.latencyMs = halfLatencyMs;
    return payload;
  }

  // Only send when something changed, plus a "heartbeat" every 1.5 seconds
  function shouldSend(state) {
    if (!lastSent) return true;
    if (state.trackId !== lastSent.trackId) return true;
    if (state.isPlaying !== lastSent.isPlaying) return true;

    var sinceLast = state.syncedAt - lastSent.syncedAt;
    if (sinceLast > 1500) return true;

    var expected = lastSent.progressMs + (state.isPlaying ? sinceLast : 0);
    if (Math.abs(state.progressMs - expected) > 600) return true; // user skipped/seeked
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
    npTimeTotal.textContent = state.durationMs ? fmt(state.durationMs) : "";
    if (state.coverUrl !== lastCover) {
      lastCover = state.coverUrl;
      npCover.src = state.coverUrl || "";
    }
    playPauseBtn.classList.toggle("playing", !!state.isPlaying);
  }

  // The progress bar and the seek slider move by themselves between updates
  function setSlider(percent) {
    seekBar.value = String(Math.round(percent * 10));
    seekBar.style.setProperty("--fill", percent + "%");
  }
  setInterval(function () {
    if (!latestState || seeking) return;
    var total = latestState.durationMs || 0;
    var pos = latestState.progressMs + (latestState.isPlaying ? Date.now() - latestState.syncedAt : 0);
    if (total && pos > total) pos = total;
    var percent = total ? (pos / total) * 100 : 0;
    npBar.style.width = percent + "%";
    setSlider(percent);
    npTimeNow.textContent = fmt(pos);
  }, 500);

  // ---------- Receiving updates from the adapter ----------
  function handleUpdate(state) {
    latestState = state;

    // A different song started: load the timing adjustment saved for it
    if (state.trackId !== offsetTrackId) {
      offsetTrackId = state.trackId;
      offsetMs = offsets[offsetTrackId] || 0;
      showOffset();
    }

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
    // A video that cannot be played is skipped when something is waiting in "Up next"
    if (queue.length > 0) {
      playNextFromQueue();
      setStatus(queueStatus, "Skipped a video: " + (message || "it could not be played."), true);
      return;
    }
    showScreen("source");
    setStatus(sourceStatus, message || "Something went wrong.", true);
  }

  // ---------- "Up next" list (YouTube) ----------
  function renderQueue() {
    queueList.innerHTML = "";
    queueEmpty.classList.toggle("hidden", queue.length > 0);
    queue.forEach(function (item, index) {
      var li = document.createElement("li");
      var num = document.createElement("span");
      num.className = "q-num";
      num.textContent = String(index + 1);
      var title = document.createElement("span");
      title.className = "q-title";
      title.textContent = item.title;
      var remove = document.createElement("button");
      remove.className = "q-remove";
      remove.setAttribute("aria-label", "Remove from Up next");
      remove.textContent = "\u2715";
      remove.addEventListener("click", function () {
        var i = queue.indexOf(item);
        if (i !== -1) { queue.splice(i, 1); renderQueue(); }
      });
      li.appendChild(num);
      li.appendChild(title);
      li.appendChild(remove);
      queueList.appendChild(li);
    });
  }

  function resetQueue() {
    queue = [];
    endedIdle = false;
    renderQueue();
  }

  // Looks up the title of a queued link through our server
  function fetchTitle(item) {
    var fallback = item.source.videoId ? "YouTube video" : "YouTube playlist";
    if (typeof fetch !== "function") { item.title = fallback; renderQueue(); return; }
    var query = item.source.videoId ? "v=" + encodeURIComponent(item.source.videoId) : "list=" + encodeURIComponent(item.source.listId);
    fetch("/api/yt-info?" + query)
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (info) {
        item.title = (info && info.title) ? (info.author ? info.title + " - " + info.author : info.title) : fallback;
        renderQueue();
      })
      .catch(function () { item.title = fallback; renderQueue(); });
  }

  function addToQueue(source) {
    var item = { source: source, title: "Loading title..." };
    queue.push(item);
    renderQueue();
    fetchTitle(item);
    if (endedIdle) playNextFromQueue(); // the last song already ended, so start right away
  }

  // Plays the next queued link. Returns false when the list is empty.
  function playNextFromQueue() {
    if (queue.length === 0) return false;
    var item = queue.shift();
    endedIdle = false;
    renderQueue();
    if (adapter && typeof adapter.load === "function") adapter.load(item.source); // same player: keeps playing on phones
    else startAdapter(createYouTubeAdapter(item.source));
    return true;
  }

  // The adapter says the song (or the whole playlist) has finished
  function handleEnded() {
    if (!playNextFromQueue()) endedIdle = true;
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
    offsetTrackId = "";
    offsetMs = 0;
    showOffset();
    npBar.style.width = "0%";
    setSlider(0);
    seeking = false;
    npTimeNow.textContent = "0:00";
    npTimeTotal.textContent = "";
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
    var canSeek = typeof adapter.seek === "function";
    seekBar.classList.toggle("hidden", !canSeek);
    barWrap.classList.toggle("hidden", canSeek);
    queueCard.classList.toggle("hidden", !adapter.supportsQueue);
    setStatus(queueStatus, "");
    npTitle.textContent = "Starting...";
    npArtist.textContent = "";
    npLyricStatus.textContent = "";
    npCover.removeAttribute("src");
    showScreen("playing");
    keepAwake();
    adapter.start(handleUpdate, handleError, handleEnded);
  }

  // ---------- Joining the TV's room ----------
  function joinRoom(code, auto) {
    socket.emit("remote:join", code, function (res) {
      if (res && res.ok) {
        roomCode = code;
        save("remoteRoomCode", code);
        connectedCode.textContent = code;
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

  socket.on("disconnect", function () { banner.classList.remove("hidden"); });
  socket.on("connect_error", function () { banner.classList.remove("hidden"); });

  socket.on("connect", function () {
    banner.classList.add("hidden");
    if (roomFromLink) {
      var linked = roomFromLink;
      roomFromLink = "";
      setStatus(pairStatus, "Connecting...");
      joinRoom(linked, false);
    } else if (roomCode) {
      joinRoom(roomCode, true);
    }
  });

  // ---------- Buttons ----------
  $("connect-btn").addEventListener("click", function () {
    var code = codeInput.value.trim();
    if (!/^\d{6}$/.test(code)) {
      setStatus(pairStatus, "Please enter the 6-digit code from the TV.", true);
      return;
    }
    setStatus(pairStatus, "Connecting...");
    joinRoom(code, false);
  });

  $("src-demo").addEventListener("click", function () {
    resetQueue();
    startAdapter(createDemoAdapter());
  });

  $("src-youtube").addEventListener("click", function () {
    if (typeof createYouTubeAdapter !== "function") {
      setStatus(sourceStatus, "YouTube support is not loaded. Please reload the page.", true);
      return;
    }
    var source = parseYouTubeLink($("yt-link").value);
    if (!source) {
      setStatus(sourceStatus, "That does not look like a YouTube link.", true);
      return;
    }
    resetQueue();
    startAdapter(createYouTubeAdapter(source));
  });

  $("src-spotify").addEventListener("click", function () {
    if (typeof createSpotifyAdapter !== "function") {
      setStatus(sourceStatus, "Spotify support is not loaded. Please reload the page.", true);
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

  $("stop-btn").addEventListener("click", function () {
    resetQueue();
    stopAdapter(true);
    showScreen("source");
  });

  playPauseBtn.addEventListener("click", function () {
    if (adapter && adapter.togglePlay) adapter.togglePlay();
  });
  $("demo-next").addEventListener("click", function () {
    // With songs waiting in "Up next", the next button jumps to the first of them
    if (adapter && adapter.supportsQueue && queue.length > 0) { playNextFromQueue(); return; }
    if (adapter && adapter.next) adapter.next();
  });

  $("queue-add").addEventListener("click", function () {
    var source = typeof parseYouTubeLink === "function" ? parseYouTubeLink($("queue-link").value) : null;
    if (!source) {
      setStatus(queueStatus, "That does not look like a YouTube link.", true);
      return;
    }
    if (queue.length >= 50) {
      setStatus(queueStatus, "The list is full (50 songs).", true);
      return;
    }
    $("queue-link").value = "";
    setStatus(queueStatus, "");
    addToQueue(source);
  });

  // ---------- Seek slider ----------
  function seekMsFromSlider() {
    var total = latestState && latestState.durationMs ? latestState.durationMs : 0;
    return Math.round((parseInt(seekBar.value, 10) / 1000) * total);
  }
  // While dragging: show the time under the finger
  seekBar.addEventListener("input", function () {
    if (!latestState || !latestState.durationMs) return;
    seeking = true;
    npTimeNow.textContent = fmt(seekMsFromSlider());
    seekBar.style.setProperty("--fill", (parseInt(seekBar.value, 10) / 10) + "%");
  });
  // On release: jump there
  seekBar.addEventListener("change", function () {
    if (!adapter || typeof adapter.seek !== "function" || !latestState || !latestState.durationMs) {
      seeking = false;
      return;
    }
    var ms = seekMsFromSlider();
    adapter.seek(ms);
    // Tell the TV straight away; the player confirms the exact position a moment later
    latestState.progressMs = ms;
    latestState.syncedAt = Date.now();
    push(latestState, true);
    setTimeout(function () { seeking = false; }, 600);
  });

  $("manual-btn").addEventListener("click", function () {
    var text = $("manual-input").value.trim();
    if (!text || !adapter || !adapter.overrideInfo) return;
    var match = text.match(/^(.+?)\s[-\u2013\u2014]\s(.+)$/);
    adapter.overrideInfo(match ? match[1] : "", match ? match[2] : text);
  });

  // ---------- Lyric timing offset ----------
  // "+" makes lyrics appear LATER. "-" makes them appear EARLIER. Saved for each song.
  function showOffset() {
    var seconds = (offsetMs / 1000).toFixed(1);
    offsetValue.textContent = (offsetMs > 0 ? "+" : "") + seconds + "s";
  }
  function changeOffset(delta) {
    if (!latestState) return;
    offsetMs = delta === 0 ? 0 : offsetMs + delta;
    if (offsetMs === 0) delete offsets[offsetTrackId];
    else offsets[offsetTrackId] = offsetMs;

    // Keep only the most recent 200 songs
    var keys = Object.keys(offsets);
    if (keys.length > 200) delete offsets[keys[0]];
    save("lyricOffsets", JSON.stringify(offsets));

    showOffset();
    push(latestState, true);
  }
  $("offset-minus").addEventListener("click", function () { changeOffset(-500); });
  $("offset-plus").addEventListener("click", function () { changeOffset(500); });
  $("offset-reset").addEventListener("click", function () { changeOffset(0); });
  $("offset-minus5").addEventListener("click", function () { changeOffset(-5000); });
  $("offset-plus5").addEventListener("click", function () { changeOffset(5000); });
  showOffset();
})();
