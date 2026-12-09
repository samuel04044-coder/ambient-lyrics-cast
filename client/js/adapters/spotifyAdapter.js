(function (global) {
  "use strict";

  var AUTH_URL = "https://accounts.spotify.com/authorize";
  var TOKEN_URL = "https://accounts.spotify.com/api/token";
  var PLAYER_URL = "https://api.spotify.com/v1/me/player/currently-playing?additional_types=episode";
  var SCOPES = "user-read-currently-playing user-read-playback-state";
  var POLL_MS = 3000;

  // ---------- Small storage helpers ----------
  function get(key) {
    try { return localStorage.getItem(key) || ""; } catch (e) { return ""; }
  }
  function set(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
  }
  function remove(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  // ---------- Helpers for the secure login (PKCE) ----------
  function randomString(length) {
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    var bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    var out = "";
    for (var i = 0; i < length; i++) out += chars.charAt(bytes[i] % chars.length);
    return out;
  }

  function base64Url(buffer) {
    var bytes = new Uint8Array(buffer);
    var text = "";
    for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function sha256(text) {
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  }

  function formBody(obj) {
    var parts = [];
    for (var key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(obj[key]));
      }
    }
    return parts.join("&");
  }

  function createSpotifyAdapter(clientId, redirectUri) {
    var running = false;
    var timer = null;
    var pollInFlight = false;
    var nextDelay = POLL_MS;
    var errorCount = 0;
    var lastTrack = null;
    var onUpdate = null;
    var onError = null;

    // ---------- Tokens ----------
    function saveTokens(data) {
      set("spotifyAccessToken", data.access_token);
      if (data.refresh_token) set("spotifyRefreshToken", data.refresh_token);
      set("spotifyExpiresAt", String(Date.now() + data.expires_in * 1000 - 60000));
      set("spotifyClientIdUsed", clientId);
    }

    function clearTokens() {
      remove("spotifyAccessToken");
      remove("spotifyRefreshToken");
      remove("spotifyExpiresAt");
      remove("spotifyClientIdUsed");
    }

    function requestTokens(params) {
      return fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody(params)
      }).then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok || data.error) {
            throw new Error(data.error_description || data.error || "Spotify login failed");
          }
          return data;
        });
      });
    }

    function refreshAccessToken() {
      var refresh = get("spotifyRefreshToken");
      if (!refresh) {
        var err = new Error("Please log in to Spotify again.");
        err.fatal = true;
        return Promise.reject(err);
      }
      return requestTokens({
        grant_type: "refresh_token",
        refresh_token: refresh,
        client_id: clientId
      }).then(saveTokens).catch(function (e) {
        // A network hiccup (TypeError) is temporary. Anything else means the login is no good.
        if (!(e instanceof TypeError)) {
          e.fatal = true;
          clearTokens();
        }
        throw e;
      });
    }

    function getValidToken() {
      var token = get("spotifyAccessToken");
      var expires = parseInt(get("spotifyExpiresAt"), 10) || 0;
      if (token && Date.now() < expires) return Promise.resolve(token);
      return refreshAccessToken().then(function () {
        return get("spotifyAccessToken");
      });
    }

    // ---------- Login ----------
    function isLoggedIn() {
      return !!get("spotifyRefreshToken") && get("spotifyClientIdUsed") === clientId;
    }

    function login() {
      var host = location.hostname;
      var isLoopback = host === "127.0.0.1" || host === "[::1]";
      if (!isLoopback && location.protocol !== "https:") {
        alert("Spotify only allows login from http://127.0.0.1:3000/remote or an https address.\n\nPlease open the remote page using 127.0.0.1 on this computer.");
        return;
      }

      var verifier = randomString(64);
      var state = randomString(16);
      set("spotifyVerifier", verifier);
      set("spotifyAuthState", state);

      sha256(verifier).then(function (hash) {
        var url = AUTH_URL + "?" + formBody({
          client_id: clientId,
          response_type: "code",
          redirect_uri: redirectUri,
          code_challenge_method: "S256",
          code_challenge: base64Url(hash),
          state: state,
          scope: SCOPES
        });
        location.href = url;
      });
    }

    // Called when Spotify sends the person back to our page with ?code=...
    function handleRedirect() {
      var params = new URLSearchParams(location.search);

      if (params.get("error")) {
        return Promise.reject(new Error("Spotify login was cancelled or refused (" + params.get("error") + ")."));
      }
      if (!params.get("code") || params.get("state") !== get("spotifyAuthState")) {
        return Promise.reject(new Error("Spotify login could not be verified. Please try again."));
      }

      return requestTokens({
        grant_type: "authorization_code",
        code: params.get("code"),
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: get("spotifyVerifier")
      }).then(function (data) {
        saveTokens(data);
        remove("spotifyVerifier");
        remove("spotifyAuthState");
      });
    }

    // ---------- Turning Spotify's answer into our standard TrackState ----------
    function emitNothing() {
      var state;
      if (lastTrack) {
        state = AdapterInterface.createTrackState({});
        for (var key in lastTrack) state[key] = lastTrack[key];
        state.isPlaying = false;
        state.syncedAt = Date.now();
      } else {
        state = AdapterInterface.createTrackState({
          trackId: "spotify-idle",
          title: "Nothing playing",
          artist: "Start music in the Spotify app",
          lyrics: []
        });
      }
      lastTrack = state;
      if (onUpdate) onUpdate(state);
    }

    function emitFromData(data, started, finished) {
      var item = data.item;
      if (!item) return emitNothing(); // for example during an ad

      var isEpisode = item.type === "episode";
      var images;
      var artist;
      var album;

      if (isEpisode) {
        images = (item.images && item.images.length) ? item.images : (item.show ? item.show.images : []);
        artist = item.show ? (item.show.publisher || item.show.name) : "";
        album = item.show ? item.show.name : "";
      } else {
        images = item.album ? item.album.images : [];
        artist = (item.artists || []).map(function (a) { return a.name; }).join(", ");
        album = item.album ? item.album.name : "";
      }

      var state = AdapterInterface.createTrackState({
        isPlaying: !!data.is_playing,
        trackId: item.id || item.uri || item.name,
        title: item.name,
        artist: artist,
        album: album,
        coverUrl: (images && images[0]) ? images[0].url : "",
        durationMs: item.duration_ms || 0,
        progressMs: data.progress_ms || 0,
        // The position was true about halfway through our request
        syncedAt: Math.round((started + finished) / 2),
        lyrics: isEpisode ? [] : null // null = remote.js looks the lyrics up
      });

      lastTrack = state;
      if (onUpdate) onUpdate(state);
    }

    // ---------- Polling ----------
    function schedule() {
      if (!running) return;
      timer = setTimeout(poll, nextDelay);
    }

    function fail(message) {
      stop();
      if (onError) onError(message);
    }

    function poll() {
      if (!running || pollInFlight) return;
      pollInFlight = true;
      nextDelay = POLL_MS;
      var started = Date.now();

      getValidToken()
        .then(function (token) {
          started = Date.now();
          return fetch(PLAYER_URL, { headers: { Authorization: "Bearer " + token } });
        })
        .then(function (res) {
          var finished = Date.now();

          if (res.status === 204) { errorCount = 0; return emitNothing(); }
          if (res.status === 429) {
            nextDelay = (parseInt(res.headers.get("Retry-After"), 10) || 5) * 1000;
            return;
          }
          if (res.status === 401) {
            set("spotifyExpiresAt", "0"); // forces a fresh token on the next poll
            throw new Error("Spotify session refreshed, retrying");
          }
          if (res.status === 403) {
            var forbidden = new Error("Spotify refused access. Check that your account is added under User Management in the Spotify dashboard, and tell me if it mentions Premium.");
            forbidden.fatal = true;
            throw forbidden;
          }
          if (!res.ok) throw new Error("Spotify error " + res.status);

          return res.json().then(function (data) {
            errorCount = 0;
            emitFromData(data, started, finished);
          });
        })
        .catch(function (err) {
          if (err && err.fatal) return fail(err.message);
          errorCount++;
          if (errorCount >= 6) fail("Lost connection to Spotify. Please connect again.");
        })
        .then(function () {
          pollInFlight = false;
          schedule();
        });
    }

    // ---------- Adapter functions required by the interface ----------
    function start(updateCallback, errorCallback) {
      onUpdate = updateCallback;
      onError = errorCallback;
      running = true;
      errorCount = 0;
      lastTrack = null;
      poll();
    }

    function stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
    }

    return {
      name: "spotify",
      hasControls: false,
      isLoggedIn: isLoggedIn,
      login: login,
      handleRedirect: handleRedirect,
      start: start,
      stop: stop
    };
  }

  global.createSpotifyAdapter = createSpotifyAdapter;
})(window);