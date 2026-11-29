const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const Ajv2020 = require("ajv/dist/2020").default;
const addFormats = require("ajv-formats").default;
const { startServer } = require("../dist/main.js");

function readContract(file) {
  return JSON.parse(readFileSync(join(__dirname, "../../../contracts", file), "utf8"));
}

test("NestJS serves fixture health and a valid DemoSnapshot over HTTP", { timeout: 10_000 }, async (t) => {
  process.env.TRANSIT_DB_PATH = ":memory:";
  const app = await startServer(0);
  t.after(() => app.close());
  const baseUrl = await app.getUrl();

  async function getFixture(path) {
    const response = await fetch(`${baseUrl}/api/v1/${path}`, {
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^application\/json\b/);
    assert.equal(response.headers.get("x-transit-mode"), "fixture");
    return response.json();
  }

  assert.deepEqual(await getFixture("health"), {
    status: "ok",
    mode: "fixture",
    not_implemented: ["customer_protocol"],
  });

  const demo = await getFixture("demo");
  const ajv = new Ajv2020();
  addFormats(ajv);
  const validate = ajv.compile(readContract("foundation-v1.schema.json"));
  assert.ok(validate(demo), ajv.errorsText(validate.errors));

  assert.deepEqual(demo, {
    schema_version: 1,
    mode: "fixture",
    cartography: readContract("examples/cartography.json"),
    plan: readContract("examples/trip-plan.json"),
    experiment: {
      ...readContract("examples/experiment-state.json"),
      config: readContract("examples/experiment-config.json"),
    },
    deliveries: readContract("examples/telemetry.json"),
    analysis: readContract("examples/analysis-result.json"),
    validation: readContract("examples/validation-result.json"),
  });
});
