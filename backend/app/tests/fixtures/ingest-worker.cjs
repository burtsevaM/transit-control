const { parentPort, workerData } = require("node:worker_threads");
const { ObservationsService } = require("../../dist/observations.service.js");

const service = new ObservationsService(workerData.databasePath);
try {
  const gate = new Int32Array(workerData.gate);
  parentPort.postMessage("ready");
  Atomics.wait(gate, 0, 0, 5_000);
  parentPort.postMessage(service.ingest("run", workerData.delivery));
} finally {
  service.onModuleDestroy();
}
