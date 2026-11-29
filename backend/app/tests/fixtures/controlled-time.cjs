const assert = require("node:assert/strict");

function controlledTime() {
  let now = 0;
  let timer;
  return {
    now: () => now,
    schedule(delay, callback) {
      assert.equal(timer, undefined);
      const scheduled = { at: now + delay, callback };
      timer = scheduled;
      return () => { if (timer === scheduled) timer = undefined; };
    },
    tick(ms) {
      now += ms;
      if (timer?.at <= now) {
        const { callback } = timer;
        timer = undefined;
        callback();
      }
    },
    hasTimer: () => timer !== undefined,
  };
}

module.exports = { controlledTime };
