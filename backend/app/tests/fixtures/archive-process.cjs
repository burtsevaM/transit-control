const { startServer } = require("../../dist/main.js");
const { FixtureSimProvider } = require("../../dist/sim.port.js");
const { FixtureMathProvider } = require("../../dist/math.port.js");

const calls = { sim: 0, math: 0 };
for (const [prototype, method, name] of [
  [FixtureSimProvider.prototype, "simulate", "sim"],
  [FixtureMathProvider.prototype, "analyze", "math"],
]) {
  const original = prototype[method];
  prototype[method] = function (...args) {
    calls[name]++;
    return original.apply(this, args);
  };
}

(async () => {
  const app = await startServer(0);
  process.once("disconnect", () => void app.close());
  process.on("message", (message) => {
    if (message === "calls") process.send(calls);
  });
  process.send({ url: await app.getUrl() });
})().catch((error) => { console.error(error); process.exitCode = 1; process.disconnect(); });
