const test = require("node:test");
const assert = require("node:assert/strict");
const { processRestApiBacnet } = require("../src/bms-connections/adapters/distech-api/device-communication");

function makeDevice() {
  return {
    identity: { deviceName: "valve-2" },
    controller: { protocol: "restAPIBacnet", model: "distechControlsV2", ipAddress: "10.0.0.5", login: "a", password: "b" },
    transmitTime: Date.now(),
    bacnet: {
      objects: {
        setpoint: { objectName: "valve-2-setpoint-5022", objectType: "analogValue", instanceNum: 5022, dataDirection: "downlink", value: 15 }
      }
    }
  };
}

test("writes uplink values before reading and storing downlink values", async () => {
  const device = makeDevice();
  device.bacnet.objects.temperature = {
    objectName: "valve-2-temperature-5023", objectType: "analogValue", instanceNum: 5023, dataDirection: "uplink", value: 19
  };
  const requests = [];
  const httpClient = {
    request: async (request) => {
      requests.push(request);
      if (request.url.endsWith("/write-property-multiple")) return { status: 200, data: "{}" };
      return { status: 200, data: JSON.stringify({ results: [{ type: "analogValue", instance: 5022, value: "22" }] }) };
    }
  };

  const outcome = await processRestApiBacnet(device, { httpClient });

  assert.deepEqual(outcome, { handled: true, ok: true });
  assert.deepEqual(requests.map((request) => request.url.split("/").pop()), ["write-property-multiple", "read-property-multiple"]);
  assert.deepEqual(requests[0].data["property-references"], [{ type: "analogValue", instance: 5023, property: "presentValue", value: 19 }]);
  assert.deepEqual(requests[1].data["property-references"], [{ type: "analogValue", instance: 5022, property: "presentValue" }]);
  assert.equal(device.bacnet.objects.setpoint.value, 22);
});

test("a missing uplink object creates and initializes all mapped objects before reading downlink", async () => {
  const device = makeDevice();
  device.bacnet.objects.temperature = {
    objectName: "valve-2-temperature-5023", objectType: "analogValue", instanceNum: 5023, dataDirection: "uplink", value: 19
  };
  const requests = [];
  const httpClient = {
    request: async (request) => {
      requests.push(request);
      if (requests.length === 1) return { status: 200, data: "Unknown Object" };
      if (request.url.endsWith("/read-property-multiple")) {
        return { status: 200, data: JSON.stringify({ results: [{ type: "analogValue", instance: 5022, value: 21 }] }) };
      }
      return { status: 200, data: "{}" };
    }
  };

  const outcome = await processRestApiBacnet(device, { httpClient, getInitialValues: async () => ({ setpoint: 21 }) });

  assert.deepEqual(outcome, { handled: true, ok: true });
  assert.deepEqual(requests.map((request) => request.url.split("/").pop()), [
    "write-property-multiple", "batch", "write-property-multiple", "read-property-multiple"
  ]);
  assert.deepEqual(requests[1].data.requests.map((request) => request.body["instance-number"]), [5022, 5023]);
  assert.deepEqual(requests[2].data["property-references"], [
    { type: "analogValue", instance: 5022, property: "presentValue", value: 21 },
    { type: "analogValue", instance: 5023, property: "presentValue", value: 19 }
  ]);
  assert.equal(device.bacnet.objects.setpoint.value, 21);
});

test("a missing downlink object is read, created, written with the schedule value, then read again", async () => {
  const steps = [];
  let created = false;
  const httpClient = {
    request: async (request) => {
      const url = request.url;
      if (url.endsWith("/batch")) { steps.push("create"); created = true; return { status: 200, data: "{}" }; }
      if (url.endsWith("/write-property-multiple")) {
        steps.push(`write ${request.data["property-references"][0].value}`);
        return { status: 200, data: "{}" };
      }
      steps.push(created ? "read ok" : "read failed");
      return { status: 200, data: created ? JSON.stringify({ results: [{ type: "analogValue", instance: 5022, value: 21 }] }) : "Unknown Object" };
    }
  };
  const device = makeDevice();

  const outcome = await processRestApiBacnet(device, { httpClient, getInitialValues: async () => ({ setpoint: 21 }) });

  assert.deepEqual(outcome, { handled: true, ok: true });
  assert.deepEqual(steps, ["read failed", "create", "write 21", "read ok"]);
  assert.equal(device.bacnet.objects.setpoint.value, 21);
});

for (const scenario of [
  { name: "uplink write", responses: [{ status: 400, data: "write-access-denied" }], message: "Read Only object", direction: "uplink" },
  { name: "downlink read", responses: [{ status: 401, data: "" }], message: "Authorization error", direction: "downlink" },
  { name: "object creation", responses: [{ status: 200, data: "Unknown Object" }, { status: 401, data: "" }], message: "Object creation failed", direction: "downlink" },
  { name: "initial value write", responses: [{ status: 200, data: "Unknown Object" }, { status: 200, data: "{}" }, { status: 401, data: "" }], message: "Writing values after creation failed", direction: "downlink" },
  { name: "downlink reread", responses: [{ status: 200, data: "Unknown Object" }, { status: 200, data: "{}" }, { status: 200, data: "{}" }, { status: 200, data: "Unknown Object" }], message: "Reading the created objects failed", direction: "downlink" },
  { name: "invalid downlink response", responses: [{ status: 200, data: "not JSON" }], message: "Invalid downlink response", direction: "downlink" }
]) {
  test(`stops and logs an error on ${scenario.name}`, async () => {
    const device = makeDevice();
    if (scenario.direction === "uplink") {
      device.bacnet.objects.temperature = {
        objectName: "valve-2-temperature-5023", objectType: "analogValue", instanceNum: 5023, dataDirection: "uplink", value: 19
      };
    }
    const logs = [];
    let calls = 0;
    const httpClient = {
      request: async () => {
        assert.ok(calls < scenario.responses.length, "unexpected additional request");
        return scenario.responses[calls++];
      }
    };

    const outcome = await processRestApiBacnet(device, { httpClient, log: (...args) => logs.push(args) });

    assert.deepEqual(outcome, { handled: true, ok: false });
    assert.equal(calls, scenario.responses.length);
    assert.ok(logs.some(([level, message]) => level === "error" && message.includes(scenario.message)));
    assert.equal(device.bacnet.objects.setpoint.value, 15);
  });
}
