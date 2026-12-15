(function (global) {
  "use strict";

  // Three made-up songs with short, original lyrics so you can test without any account.
  var SONGS = [
    {
      id: "demo-1",
      title: "Midnight Drive",
      artist: "The Test Tones",
      album: "Demo Sessions",
      colors: ["#ff5f6d", "#ffc371"],
      durationMs: 48000,
      lyrics: [
        { timeMs: 3000, text: "Streetlights fading in the rear view" },
        { timeMs: 8000, text: "Nothing but the road ahead" },
        { timeMs: 13000, text: "Windows down and the night is humming" },
        { timeMs: 18000, text: "Every worry left unsaid" },
        { timeMs: 23000, text: "Drive, drive, we keep on driving" },
        { timeMs: 28000, text: "Chasing the edge of the dawn" },
        { timeMs: 33000, text: "Drive, drive, we keep on driving" },
        { timeMs: 38000, text: "Till the city is gone" }
      ]
    },
    {
      id: "demo-2",
      title: "Ocean Static",
      artist: "Blue Signal",
      album: "Demo Sessions",
      colors: ["#2193b0", "#6dd5ed"],
      durationMs: 48000,
      lyrics: [
        { timeMs: 3000, text: "Waves are talking through the radio" },
        { timeMs: 8000, text: "Salt and silver on the air" },
        { timeMs: 13000, text: "Pull me under, pull me slowly" },
        { timeMs: 18000, text: "I will meet you over there" },
        { timeMs: 23000, text: "Static, static on the water" },
        { timeMs: 28000, text: "Every sound a little light" },
        { timeMs: 33000, text: "Static, static on the water" },
        { timeMs: 38000, text: "Carry me into the night" }
      ]
    },
    {
      id: "demo-3",
      title: "Paper Lanterns",
      artist: "Juniper Hill",
      album: "Demo Sessions",
      colors: ["#8e2de2", "#4a00e0"],
      durationMs: 48000,
      lyrics: [
        { timeMs: 3000, text: "Light a lantern, let it travel" },
        { timeMs: 8000, text: "Over rooftops, over trees" },
        { timeMs: 13000, text: "All the wishes that we whispered" },
        { timeMs: 18000, text: "Floating softly on the breeze" },
        { timeMs: 23000, text: "Higher, higher, little flame" },
        { timeMs: 28000, text: "Show the sky our names" },
        { timeMs: 33000, text: "Higher, higher, little flame" },
        { timeMs: 38000, text: "Nothing is the same" }
      ]
    }
  ];

  // Makes a colorful cover image on the spot (no internet needed)
  function makeCover(c1, c2, letter) {
    var svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="' + c1 + '"/>' +
      '<stop offset="1" stop-color="' + c2 + '"/>' +
      '</linearGradient></defs>' +
      '<rect width="600" height="600" fill="url(#g)"/>' +
      '<text x="300" y="380" font-size="260" font-family="Arial" font-weight="700" ' +
      'fill="rgba(255,255,255,0.85)" text-anchor="middle">' + letter + '</text>' +
      '</svg>';
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function createDemoAdapter() {
    var songIndex = 0;
    var playing = true;
    var progressAtMark = 0;   // song position when the clock was last reset
    var markTime = 0;         // real time when the clock was last reset
    var timer = null;
    var onUpdate = null;

    function position() {
      return playing ? progressAtMark + (Date.now() - markTime) : progressAtMark;
    }

    function emit() {
      var song = SONGS[songIndex];
      if (!onUpdate) return;
      onUpdate(AdapterInterface.createTrackState({
        isPlaying: playing,
        trackId: song.id,
        title: song.title,
        artist: song.artist,
        album: song.album,
        coverUrl: makeCover(song.colors[0], song.colors[1], song.title.charAt(0)),
        durationMs: song.durationMs,
        progressMs: Math.round(position()),
        syncedAt: Date.now(),
        lyrics: song.lyrics
      }));
    }

    function goToSong(index) {
      songIndex = (index + SONGS.length) % SONGS.length;
      progressAtMark = 0;
      markTime = Date.now();
      playing = true;
      emit();
    }

    return {
      name: "demo",
      hasControls: true,

      start: function (updateCallback) {
        onUpdate = updateCallback;
        songIndex = 0;
        playing = true;
        progressAtMark = 0;
        markTime = Date.now();
        emit();
        // Once a second: move to the next song if this one ended, else report progress
        timer = setInterval(function () {
          if (position() >= SONGS[songIndex].durationMs) {
            goToSong(songIndex + 1);
          } else {
            emit();
          }
        }, 1000);
      },

      stop: function () {
        if (timer) clearInterval(timer);
        timer = null;
        onUpdate = null;
      },

      togglePlay: function () {
        progressAtMark = position();
        playing = !playing;
        markTime = Date.now();
        emit();
        return playing;
      },

      next: function () {
        goToSong(songIndex + 1);
      },

      // Jump to another position (in milliseconds)
      seek: function (ms) {
        progressAtMark = Math.max(0, ms);
        markTime = Date.now();
        emit();
      }
    };
  }

  global.createDemoAdapter = createDemoAdapter;
})(window);