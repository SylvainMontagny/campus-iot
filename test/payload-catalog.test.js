const test = require("node:test");
const assert = require("node:assert/strict");
const { createPayloadCatalog } = require("../src/lorawan-to-bacnet/payload-catalog");
const { extractPayloadCatalogEntry } = require("../src/lorawan-to-bacnet/payload-mapping");

test("keeps the union of observed payload names only in memory", () => {
  const catalog = createPayloadCatalog();
  catalog.record({ deviceProfile: "sensor", payloadNames: ["temperature"] });
  catalog.record({ deviceProfile: "sensor", payloadNames: ["humidity", "temperature"] });

  const result = catalog.get();
  assert.deepEqual(result, { sensor: ["temperature", "humidity"] });
  result.sensor.push("external");
  assert.deepEqual(catalog.get(), { sensor: ["temperature", "humidity"] });
  assert.deepEqual(createPayloadCatalog().get(), {});
});

test("clears only modified or deleted profiles after a configuration change", () => {
  const catalog = createPayloadCatalog();
  for (const deviceProfile of ["changed", "debug", "unchanged", "deleted", "new"]) {
    catalog.record({ deviceProfile, payloadNames: ["temperature"] });
  }
  const previous = {
    changed: { identity: { maxDevNum: 2 } },
    debug: { controller: { debug: [] } },
    unchanged: { identity: { maxDevNum: 2 } },
    deleted: {}
  };
  const next = {
    changed: { identity: { maxDevNum: 3 } },
    debug: { controller: { debug: ["all"] } },
    unchanged: { identity: { maxDevNum: 2 } },
    new: {}
  };

  catalog.updateProfiles(previous, next);
  assert.deepEqual(catalog.get(), {
    changed: [], debug: [], unchanged: ["temperature"], new: ["temperature"]
  });
  catalog.record({ deviceProfile: "changed", payloadNames: ["humidity"] });
  assert.deepEqual(catalog.get().changed, ["humidity"]);
});

test("keeps nested Requea payload paths for profile suggestions", () => {
  const catalog = createPayloadCatalog();
  catalog.record(extractPayloadCatalogEntry({
    uplink: {
      description: "usmb-valve-1",
      decoded: { data: [{ valveTemperature: 25, valveSetpoint: 25 }] }
    }
  }));
  assert.deepEqual(catalog.get(), {
    "usmb-valve": ["data[0].valveTemperature", "data[0].valveSetpoint"]
  });
});

test("saving a profile clears its suggestions through the configuration API", async (context) => {
  const storage = require("../src/config/storage");
  const mqtt = require("../src/mqtt-connections/service");
  const auth = require("../src/auth/service");
  const originalCreateMqttService = mqtt.createMqttService;
  const profile = () => ({
    identity: { maxDevNum: 2 },
    controller: { protocol: "bacnet", ipAddress: "127.0.0.1", connectionName: "", debug: [] },
    lorawan: { networkServer: "requea" },
    bacnet: { offsetAV: 0, offsetBV: 0, instanceRangeAV: 0, instanceRangeBV: 0, objects: {} }
  });
  let saved = {
    deviceProfiles: { sensor: profile(), other: profile() },
    connections: {},
    deviceConnections: { sensor: "", other: "" }
  };
  let record;
  context.mock.method(storage, "readConfig", async () => structuredClone(saved));
  context.mock.method(storage, "writeConfig", async (config) => { saved = structuredClone(config); });
  context.mock.method(auth, "readPasswordHash", async () => null);
  context.mock.method(mqtt, "createMqttService", (options) => {
    record = options.onPayloadCatalogUpdate;
    return originalCreateMqttService(options);
  });
  const { app } = require("../server");
  const server = app.listen(0);
  context.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const getCatalog = async () => (await fetch(`${baseUrl}/api/lorawan-payload-catalog`)).json();
  const save = async (config) => fetch(`${baseUrl}/api/config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config)
  });
  record({ deviceProfile: "sensor", payloadNames: ["temperature"] });
  record({ deviceProfile: "other", payloadNames: ["humidity"] });

  assert.equal((await save(saved)).status, 200);
  assert.deepEqual(await getCatalog(), { sensor: ["temperature"], other: ["humidity"] });

  const invalid = structuredClone(saved);
  invalid.deviceProfiles.sensor.identity.maxDevNum = -1;
  assert.equal((await save(invalid)).status, 400);
  assert.deepEqual(await getCatalog(), { sensor: ["temperature"], other: ["humidity"] });

  const changed = structuredClone(saved);
  changed.deviceProfiles.sensor.controller.debug = ["all"];
  assert.equal((await save(changed)).status, 200);
  assert.deepEqual(await getCatalog(), { sensor: [], other: ["humidity"] });
  record({ deviceProfile: "sensor", payloadNames: ["newValue"] });
  assert.deepEqual(await getCatalog(), { sensor: ["newValue"], other: ["humidity"] });

  const deleted = structuredClone(saved);
  delete deleted.deviceProfiles.sensor;
  delete deleted.deviceConnections.sensor;
  assert.equal((await save(deleted)).status, 200);
  assert.deepEqual(await getCatalog(), { other: ["humidity"] });
});
