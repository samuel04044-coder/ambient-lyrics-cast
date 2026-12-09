(function (global) {
  "use strict";

  // The standard shape of a track state. Every adapter must produce this.
  // lyrics = null means "this adapter has no lyrics, please look them up".
  function createTrackState(overrides) {
    var state = {
      roomId: "",          // filled in by the server
      isPlaying: false,
      trackId: "",
      title: "",
      artist: "",
      album: "",
      coverUrl: "",
      durationMs: 0,
      progressMs: 0,
      syncedAt: Date.now(), // when progressMs was measured
      lyrics: null          // [{ timeMs: 12400, text: "..." }, ...]
    };
    if (overrides) {
      for (var key in overrides) {
        if (Object.prototype.hasOwnProperty.call(overrides, key)) {
          state[key] = overrides[key];
        }
      }
    }
    return state;
  }

  // The functions every adapter must have:
  //   name              - a short label like "demo" or "spotify"
  //   start(onUpdate, onError) - begin reporting; call onUpdate(trackState) often
  //   stop()            - stop reporting and clean up
  // Optional (only if the source supports it):
  //   hasControls = true, togglePlay(), next()
  function isValidAdapter(adapter) {
    return !!adapter &&
      typeof adapter.name === "string" &&
      typeof adapter.start === "function" &&
      typeof adapter.stop === "function";
  }

  global.AdapterInterface = {
    createTrackState: createTrackState,
    isValidAdapter: isValidAdapter
  };
})(window);