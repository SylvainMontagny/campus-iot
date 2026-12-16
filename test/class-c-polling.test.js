const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { ApplicationTag } = require("@bacnet-js/client");
const { createMqttService } = require("../src/mqtt-connections/service");
const { readPollingDownlinks: readBacnet } = require("../src/bms-connections/adapters/bacnet/device-communication");
const { readPollingDownlinks: readRest } = require("../src/bms-connections/adapters/distech-api/device-communication");

function profile(protocol, connectionName, deviceClass = "C") {
  return {
    identity: { maxDevNum: 5 },
    controller: { protocol, connectionName, ipAddress: connectionName, model: "distechControlsV2" },
    lorawan: { class: deviceClass, networkServer: "tts" },
    bacnet: {
      offsetAV: 0, offsetBV: 0, instanceRangeAV: 10, instanceRangeBV: 10,
      objects: {
        measurement: { dataDirection: "uplink", lorawanPayloadName: "reading", assignementMode: "auto", objectType: "analogValue", instanceNum: 0, value: 10 },
        setting: { dataDirection: "downlink", lorawanPayloadName: "set", assignementMode: "auto", objectType: "analogValue", instanceNum: 1, value: 10, downlinkPort: 1, downlinkPortPriority: "high", downlinkStrategy: "onChangeOfThisValue" },
        extra: { dataDirection: "downlink", lorawanPayloadName: "extra", assignementMode: "auto", objectType: "analogValue", instanceNum: 2, value: 10, downlinkPort: 1, downlinkPortPriority: "low", downlinkStrategy: "compareToUplinkObject", uplinkToCompareWith: "measurement" },
        ignored: { dataDirection: "downlink", assignementMode: "auto", objectType: "analogValue", instanceNum: 3, value: 10, downlinkPort: 2, downlinkPortPriority: "high", downlinkStrategy: "compareToUplinkObject", uplinkToCompareWith: "measurement" }
      }
    }
  };
}

function harness(profiles, readers = {}) {
  const client = new EventEmitter();
  const published = [];
  client.subscribe = (_topic, callback) => callback(null);
  client.end = () => {};
  client.publish = (topic, payload, callback) => {
    published.push({ topic, payload: JSON.parse(payload) });
    callback(null);
  };
  const service = createMqttService({
    getDeviceProfiles: async () => profiles,
    clientFactory: () => client,
    bacnetHandler: async () => ({ ok: true }),
    restApiBacnetHandler: async () => ({ ok: true }),
    ...readers
  });
  service.connect({ server: "broker", port: 1883, topic: "#" });
  client.emit("connect");
  return {
    client, service, published,
    async uplink(name) {
      client.emit("message", `v3/app/devices/${name}/up`, Buffer.from(JSON.stringify({
        end_device_ids: { device_id: name, dev_eui: `eui-${name}` },
        uplink_message: { decoded_payload: { reading: 10 } }
      })));
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
}

test("polls known class C devices by BMS, reusing strategies and complete same-port payloads", async () => {
  const profiles = { sensor: profile("bacnet", "bms1"), valve: profile("restAPIBacnet", "bms2"), classA: profile("bacnet", "bms1", "A") };
  profiles.valve.bacnet.objects.setting.downlinkStrategy = "onChangeOfThisValueWithinRange";
  profiles.valve.bacnet.objects.setting.range = [-2, 2];
  const reads = [];
  let restValue = 11;
  const readBacnetDownlinks = async (device) => {
    reads.push({ connection: device.controller.connectionName, instances: Object.values(device.bacnet.objects).map((object) => object.instanceNum).sort((a, b) => a - b) });
    for (const object of Object.values(device.bacnet.objects)) object.value = object.instanceNum === 11 ? 12 : object.instanceNum === 12 ? 15 : 10;
    return true;
  };
  const readRestDownlinks = async (device) => {
    reads.push({ connection: device.controller.connectionName, instances: Object.values(device.bacnet.objects).map((object) => object.instanceNum) });
    for (const object of Object.values(device.bacnet.objects)) object.value = object.instanceNum === 1 ? restValue : 10;
    return true;
  };
  const h = harness(profiles, { readBacnetDownlinks, readRestDownlinks });
  await h.uplink("sensor-1");
  await h.uplink("sensor-2");
  await h.uplink("valve-0");
  await h.uplink("classA-0");
  assert.equal(h.published.length, 0);

  await h.service.pollClassC();
  assert.deepEqual(reads.sort((a, b) => a.connection.localeCompare(b.connection)), [
    { connection: "bms1", instances: [11, 12, 21, 22] },
    { connection: "bms2", instances: [1, 2] }
  ]);
  assert.deepEqual(h.published, [{
    topic: "v3/app/devices/sensor-1/down/push",
    payload: { downlinks: [{ f_port: 1, decoded_payload: { set: 12, extra: 15 }, priority: "NORMAL", confirmed: true }] }
  }]);

  restValue = 13;
  await h.service.pollClassC();
  assert.equal(h.published.length, 2);
  assert.equal(h.published[1].topic, "v3/app/devices/valve-0/down/push");
  assert.equal(h.published[1].payload.downlinks[0].decoded_payload.set, 13);
  h.service.disconnect();
});

test("retries a failed publication without advancing previous values", async () => {
  const profiles = { sensor: profile("bacnet", "bms1") };
  const h = harness(profiles, { readBacnetDownlinks: async (device) => {
    for (const object of Object.values(device.bacnet.objects)) object.value = 20;
    return true;
  } });
  await h.uplink("sensor-1");
  h.client.publish = (_topic, _payload, callback) => callback(new Error("offline"));
  await h.service.pollClassC();
  assert.equal(h.service.getPreviousValues("sensor")[0].bacnet.objects.setting.value, 10);
  assert.ok(h.service.getLogs().some((entry) => entry.message.includes("Downlink publication failed")));
  h.client.publish = (topic, payload, callback) => { h.published.push({ topic, payload: JSON.parse(payload) }); callback(null); };
  await h.service.pollClassC();
  assert.equal(h.published.length, 1);
  assert.equal(h.service.getPreviousValues("sensor")[0].bacnet.objects.setting.value, 20);
  h.service.disconnect();
});

test("class C log option reports each cycle without logging scheduled device changes", async () => {
  const profiles = { sensor: profile("bacnet", "bms1"), valve: profile("restAPIBacnet", "bms2") };
  profiles.sensor.controller.debug = ["classCDownlink"];
  let value = 10;
  const reader = async (device) => {
    for (const object of Object.values(device.bacnet.objects)) object.value = object.instanceNum === 11 ? value : 10;
    return true;
  };
  const h = harness(profiles, { readBacnetDownlinks: reader, readRestDownlinks: reader });
  const messages = () => h.service.getLogs().map((entry) => entry.message);
  await h.service.pollClassC();
  assert.equal(messages().filter((message) => message === "Class C downlink process").length, 1);
  await h.uplink("sensor-1");
  await h.uplink("valve-1");
  await h.service.pollClassC();
  assert.equal(messages().filter((message) => message === "Class C downlink process").length, 2);
  assert.equal(messages().filter((message) => message.includes("Downlink scheduled.")).length, 0);

  value = 12;
  await h.service.pollClassC();
  assert.equal(messages().filter((message) => message === "Class C downlink process").length, 3);
  assert.equal(messages().filter((message) => message.includes("Downlink scheduled.")).length, 0);
  assert.equal(h.published.length, 2);
  assert.ok(!messages().some((message) => message.includes("No downlink")));
  h.service.disconnect();
});

test("class C downlinks are still sent without the device-change message", async () => {
  for (const debug of [["classCDownlink"], ["all"]]) {
    const profiles = { sensor: profile("bacnet", "bms1") };
    profiles.sensor.controller.debug = debug;
    const h = harness(profiles, { readBacnetDownlinks: async (device) => {
      for (const object of Object.values(device.bacnet.objects)) object.value = object.instanceNum === 11 ? 12 : 10;
      return true;
    } });
    await h.uplink("sensor-1");
    await h.service.pollClassC();
    assert.equal(h.published.length, 1);
    assert.ok(!h.service.getLogs().some((entry) => entry.message.includes("setting changed to '12'. Downlink scheduled.")));
    h.service.disconnect();
  }
});

test("class C logs honor All, ignore class A, and do not claim failed publications were scheduled", async () => {
  const profiles = { sensor: profile("bacnet", "bms1"), other: profile("bacnet", "bms1", "A") };
  profiles.other.controller.debug = ["classCDownlink"];
  const h = harness(profiles, { readBacnetDownlinks: async (device) => {
    for (const object of Object.values(device.bacnet.objects)) object.value = 20;
    return true;
  } });
  await h.service.pollClassC();
  assert.ok(!h.service.getLogs().some((entry) => entry.message === "Class C downlink process"));
  profiles.sensor.controller.debug = ["all"];
  await h.uplink("sensor-1");
  h.client.publish = (_topic, _payload, callback) => callback(new Error("offline"));
  await h.service.pollClassC();
  const messages = h.service.getLogs().map((entry) => entry.message);
  assert.ok(messages.includes("Class C downlink process"));
  assert.ok(messages.some((message) => message.includes("Downlink publication failed")));
  assert.ok(!messages.some((message) => message.endsWith("Downlink scheduled.")));
  h.service.disconnect();
});

test("class C range strategy sends without logging the triggering object", async () => {
  const profiles = { valve: profile("restAPIBacnet", "Apex Home") };
  profiles.valve.controller.debug = ["classCDownlink"];
  profiles.valve.bacnet.objects.setting.downlinkStrategy = "onChangeOfThisValueWithinRange";
  profiles.valve.bacnet.objects.setting.range = [-2, 2];
  let value = 11;
  const h = harness(profiles, { readRestDownlinks: async (device) => {
    for (const object of Object.values(device.bacnet.objects)) object.value = object.instanceNum === 11 ? value : 10;
    return true;
  } });
  await h.uplink("valve-1");
  await h.service.pollClassC();
  assert.equal(h.published.length, 0);
  value = 13;
  await h.service.pollClassC();
  assert.equal(h.published.length, 1);
  assert.ok(!h.service.getLogs().some((entry) => entry.message.endsWith("Downlink scheduled.")));
  h.service.disconnect();
});

test("changing only log options retains previous device values; other profile changes clear them", async () => {
  const profiles = { sensor: profile("bacnet", "bms1") };
  const h = harness(profiles);
  await h.uplink("sensor-1");
  const next = structuredClone(profiles);
  next.sensor.controller.debug = ["classCDownlink"];
  h.service.updateProfileCache(profiles, next);
  const cached = h.service.getPreviousValues("sensor");
  assert.equal(cached.length, 1);
  assert.deepEqual(cached[0].controller.debug, ["classCDownlink"]);
  const changed = structuredClone(next);
  changed.sensor.bacnet.objects.setting.instanceNum = 4;
  h.service.updateProfileCache(next, changed);
  assert.deepEqual(h.service.getPreviousValues("sensor"), []);
  h.service.disconnect();
});

test("serializes an uplink with a poll for the same device and ignores an overlapping poll", async () => {
  const profiles = { sensor: profile("bacnet", "bms1") };
  let releaseRead;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let reads = 0;
  let uplinks = 0;
  const h = harness(profiles, {
    bacnetHandler: async (device) => {
      uplinks++;
      if (uplinks > 1) device.bacnet.objects.setting.value = 20;
      return { ok: true };
    },
    readBacnetDownlinks: async (device) => {
      reads++;
      markStarted();
      await new Promise((resolve) => { releaseRead = resolve; });
      for (const object of Object.values(device.bacnet.objects)) object.value = object.instanceNum === 11 ? 20 : 10;
      return true;
    }
  });
  await h.uplink("sensor-1");
  const poll = h.service.pollClassC();
  await started;
  await h.service.pollClassC();
  await h.uplink("sensor-1");
  assert.equal(uplinks, 1);
  releaseRead();
  await poll;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(uplinks, 2);
  assert.equal(reads, 1);
  assert.equal(h.published.length, 1);
  h.service.disconnect();
});

test("discards a pending poll when the device profile is changed", async () => {
  const profiles = { sensor: profile("bacnet", "bms1") };
  let releaseRead;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const h = harness(profiles, { readBacnetDownlinks: async (device) => {
    markStarted();
    await new Promise((resolve) => { releaseRead = resolve; });
    for (const object of Object.values(device.bacnet.objects)) object.value = 20;
    return true;
  } });
  await h.uplink("sensor-1");
  const poll = h.service.pollClassC();
  await started;
  h.service.clearPreviousValues("sensor");
  releaseRead();
  await poll;
  assert.equal(h.published.length, 0);
  assert.deepEqual(h.service.getPreviousValues("sensor"), []);
  h.service.disconnect();
});

test("starts and stops exactly one ten-second timer as class C profiles change", (t) => {
  const timers = [];
  const cleared = [];
  t.mock.method(global, "setInterval", (callback, delay) => {
    const timer = { callback, delay, unref() {} };
    timers.push(timer);
    return timer;
  });
  t.mock.method(global, "clearInterval", (timer) => cleared.push(timer));
  const service = createMqttService({ getDeviceProfiles: async () => ({}) });
  service.updateClassCPolling({ a: profile("bacnet", "a", "A") });
  assert.equal(timers.length, 0);
  service.updateClassCPolling({ a: profile("bacnet", "a") });
  service.updateClassCPolling({ a: profile("bacnet", "a"), b: profile("bacnet", "b") });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 10000);
  service.updateClassCPolling({});
  assert.deepEqual(cleared, [timers[0]]);
});

test("strict BACnet polling rejects incomplete and error responses without creating objects", async () => {
  const device = { identity: { deviceName: "poll" }, controller: { protocol: "bacnet", ipAddress: "bms" }, bacnet: { objects: {
    a: { objectName: "a", objectType: 2, instanceNum: 1, dataDirection: "downlink", value: 10 }
  } } };
  const logs = [];
  const client = { readPropertyMultiple: async () => ({ values: [] }) };
  assert.equal(await readBacnet(device, { client, log: (...args) => logs.push(args) }), false);
  client.readPropertyMultiple = async () => ({ values: [{ objectId: { type: 2, instance: 1 }, values: [{ value: [{ type: ApplicationTag.ERROR, value: { errorClass: 1, errorCode: 31 } }] }] }] });
  assert.equal(await readBacnet(device, { client, log: (...args) => logs.push(args) }), false);
  assert.ok(logs.every(([level]) => level === "error"));
  assert.equal(device.bacnet.objects.a.value, 10);
});

test("strict REST polling rejects incomplete responses without creating objects", async () => {
  const device = { identity: { deviceName: "poll" }, controller: { protocol: "restAPIBacnet", model: "distechControlsV2", ipAddress: "bms" }, bacnet: { objects: {
    a: { objectName: "a", objectType: "analogValue", instanceNum: 1, dataDirection: "downlink", value: 10 }
  } } };
  const logs = [];
  const httpClient = { request: async () => ({ status: 200, data: '{"results":[]}' }) };
  assert.equal(await readRest(device, { httpClient, log: (...args) => logs.push(args) }), false);
  assert.match(logs[0][1], /Incomplete BACnet read response/);
  assert.equal(device.bacnet.objects.a.value, 10);
});

test("both BMS adapters issue a multiple-property read and store returned values", async () => {
  for (const protocol of ["bacnet", "restAPIBacnet"]) {
    const native = protocol === "bacnet";
    const objectType = native ? 2 : "analogValue";
    const device = { identity: { deviceName: "poll" }, controller: { protocol, model: "distechControlsV2", ipAddress: "bms" }, bacnet: { objects: {
      a: { objectName: "a", objectType, instanceNum: 1, dataDirection: "downlink", value: 10 },
      b: { objectName: "b", objectType, instanceNum: 2, dataDirection: "downlink", value: 10 }
    } } };
    let request;
    const ok = native
      ? await readBacnet(device, { client: { readPropertyMultiple: async (_address, refs) => {
        request = refs;
        return { values: refs.map(({ objectId }) => ({ objectId, values: [{ value: [{ type: ApplicationTag.REAL, value: objectId.instance + 20 }] }] })) };
      } } })
      : await readRest(device, { httpClient: { request: async (req) => {
        request = req.data["property-references"];
        return { status: 200, data: JSON.stringify({ results: request.map((ref) => ({ ...ref, value: ref.instance + 20 })) }) };
      } } });
    assert.equal(ok, true);
    assert.equal(request.length, 2);
    assert.equal(device.bacnet.objects.a.value, 21);
    assert.equal(device.bacnet.objects.b.value, 22);
  }
});
