const assert = require("node:assert/strict");
const { setTimeout: wait } = require("node:timers/promises");
const { test } = require("node:test");
const { foundation } = require("../dist/foundation.js");
const { startServer } = require("../dist/main.js");
const config = require("../../../contracts/examples/experiment-config.json");
const telemetry = require("../../../contracts/examples/telemetry.json");

const validateDelivery = foundation.compile({ $ref: "foundation-v1#/$defs/Delivery" });

function decode(body, experimentId) {
  if (body === "") return [];
  assert.ok(body.endsWith("\n"));
  return body.trimEnd().split("\n").map((line) => {
    const item = JSON.parse(line);
    assert.deepEqual(Object.keys(item).sort(), ["cursor", "delivery", "experiment_id"]);
    assert.equal(item.experiment_id, experimentId);
    assert.ok(Number.isSafeInteger(item.cursor) && item.cursor > 0);
    assert.ok(validateDelivery(item.delivery), foundation.errorsText(validateDelivery.errors));
    return item;
  });
}

test("external NDJSON follows committed GPS, isolates runs, and resumes across disconnects", { timeout: 10_000 }, async () => {
  process.env.TRANSIT_DB_PATH = ":memory:";
  const app = await startServer(0);
  const connection = new AbortController();
  const signal = AbortSignal.timeout(6_000);
  try {
    const experiments = (await app.getUrl()) + "/api/v1/experiments";
    async function command(body) {
      const response = await fetch(experiments, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      assert.equal(response.status, 200);
      return response.json();
    }
    const { experiment_id: first } = await command({ command: "start", config });
    const { experiment_id: other } = await command({ command: "start", config });
    await command({ command: "set_rate", experiment_id: other, playback_rate: 1_000 });
    const endpoint = experiments + "/" + first + "/telemetry";

    const invalid = await fetch(endpoint + "?after=-1", { signal });
    assert.equal(invalid.status, 400);
    await invalid.text();

    const live = await fetch(endpoint + "?follow=1", { signal: AbortSignal.any([signal, connection.signal]) });
    assert.equal(live.status, 200);
    assert.equal(live.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
    assert.equal(live.headers.get("x-transit-mode"), "fixture");
    await command({ command: "set_rate", experiment_id: first, playback_rate: 20 });

    const reader = live.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      text += decoder.decode(value, { stream: true });
    }
    const [firstLine] = decode(text.slice(0, text.indexOf("\n") + 1), first);
    assert.deepEqual(firstLine.delivery, telemetry[0]);
    connection.abort();

    // No external reader controls SIM. Retry finite reads until the timer has published the rest.
    let rest = [];
    const deadline = Date.now() + 4_000;
    do {
      await wait(50);
      const response = await fetch(endpoint + "?after=" + firstLine.cursor, { signal });
      assert.equal(response.status, 200);
      rest = decode(await response.text(), first);
    } while (rest.length < telemetry.length - 1 && Date.now() < deadline);

    const deliveries = [firstLine, ...rest];
    assert.deepEqual(deliveries.map((row) => row.delivery), telemetry);
    assert.ok(deliveries.every((row, index) => index === 0 || row.cursor > deliveries[index - 1].cursor));
    const otherResponse = await fetch(experiments + "/" + other + "/telemetry", { signal });
    const otherRows = decode(await otherResponse.text(), other);
    assert.deepEqual(otherRows.map((row) => row.delivery), telemetry);
    assert.ok(otherRows.every((row) => !deliveries.some(({ cursor }) => row.cursor === cursor)));
    const exhausted = await fetch(endpoint + "?after=" + deliveries.at(-1).cursor, { signal });
    assert.equal(await exhausted.text(), "");
  } finally {
    connection.abort();
    await app.close();
  }
});
