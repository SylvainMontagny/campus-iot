const test = require("node:test");
const assert = require("node:assert/strict");
const { validateConfig } = require("../src/config/validation");
const { createDefaultConfig } = require("../src/config/defaults");

function configuredDevice() {
  return {
    identity: { maxDevNum: 8 },
    controller: { ipAddress: "192.168.1.20" },
    bacnet: {
      offsetAV: 0,
      offsetBV: 0,
      instanceRangeAV: 10,
      instanceRangeBV: 10,
      objects: {
        temperature: {
          objectType: "analogValue",
          dataDirection: "uplink",
          assignementMode: "auto",
          instanceNum: 0,
          lorawanPayloadName: "sensor.temperature"
        }
      }
    }
  };
}

test("empty default configuration is valid", () => {
  assert.deepEqual(validateConfig(createDefaultConfig()), []);
});

test("allows a profile with no devices", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.sensor.identity.maxDevNum = 0;
  assert.deepEqual(validateConfig(config), []);
});

test("automatic allocations reserve exactly the configured number of devices", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.sensor.identity.maxDevNum = 1;
  config.deviceProfiles.other = configuredDevice();
  config.deviceProfiles.other.bacnet.offsetAV = 10;
  config.deviceProfiles.other.bacnet.offsetBV = 10;
  assert.deepEqual(validateConfig(config), []);
  config.deviceProfiles.other.bacnet.offsetAV = 9;
  assert.ok(validateConfig(config).some((error) => error.message.includes("Analog instance ranges overlap")));
  config.deviceProfiles.sensor.identity.maxDevNum = 0;
  assert.deepEqual(validateConfig(config), []);
});

test("detects overlap in the device-zero range", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.other = configuredDevice();
  config.deviceProfiles.other.bacnet.offsetAV = 5;
  config.deviceProfiles.other.bacnet.offsetBV = 200;
  assert.ok(validateConfig(config).some((error) => error.message.includes("Analog instance ranges overlap")));
});

test("detects a manual instance in the device-zero range", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.manual = configuredDevice();
  config.deviceProfiles.manual.bacnet.offsetAV = 200;
  config.deviceProfiles.manual.bacnet.offsetBV = 200;
  config.deviceProfiles.manual.bacnet.objects.temperature.assignementMode = "manual";
  config.deviceProfiles.manual.bacnet.objects.temperature.instanceNum = 0;
  assert.ok(validateConfig(config).some((error) => error.message.includes("overlaps sensor's automatic range")));
});

test("rejects malformed IPv4 addresses when devices exist", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.sensor.controller.ipAddress = "300.0.0.1";

  assert.ok(validateConfig(config).some((error) => error.path === "deviceProfiles.sensor.controller.ipAddress"));
});

test("rejects device assignments to missing connection profiles", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceConnections.sensor = "Removed connection";

  assert.ok(validateConfig(config).some((error) => error.path === "deviceConnections.sensor"));
});

test("accepts a downlink comparison that references an existing uplink", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.sensor.bacnet.objects.setpoint = {
    objectType: "analogValue",
    dataDirection: "downlink",
    assignementMode: "auto",
    instanceNum: 1,
    downlinkPort: 10,
    downlinkStrategy: "compareToUplinkObject",
    uplinkToCompareWith: "temperature"
  };

  assert.deepEqual(validateConfig(config), []);
});

test("rejects an unknown downlink comparison target", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.sensor.bacnet.objects.setpoint = {
    objectType: "analogValue",
    dataDirection: "downlink",
    assignementMode: "auto",
    instanceNum: 1,
    downlinkPort: 10,
    downlinkStrategy: "compareToUplinkObject",
    uplinkToCompareWith: "not-an-uplink"
  };

  assert.ok(validateConfig(config).some((error) => error.path.endsWith("uplinkToCompareWith")));
});

test("rejects auto objects of the same type sharing an instance number offset", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.sensor.bacnet.objects.humidity = {
    objectType: "analogValue",
    dataDirection: "uplink",
    assignementMode: "auto",
    instanceNum: 0,
    lorawanPayloadName: "sensor.humidity"
  };

  assert.ok(validateConfig(config).some((error) => error.path === "deviceProfiles.sensor.bacnet.objects.humidity.instanceNum"));
});

test("allows an analog value and a binary value to share the same instance number offset", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.sensor.bacnet.objects.alarm = {
    objectType: "binaryValue",
    dataDirection: "uplink",
    assignementMode: "auto",
    instanceNum: 0,
    lorawanPayloadName: "sensor.alarm"
  };

  assert.deepEqual(validateConfig(config), []);
});

test("rejects manual instances inside an automatic allocation range", () => {
  const config = createDefaultConfig();
  config.deviceProfiles.sensor = configuredDevice();
  config.deviceProfiles.manual = {
    identity: { maxDevNum: 2 },
    controller: { ipAddress: "192.168.1.20" },
    bacnet: {
      offsetAV: 200,
      offsetBV: 200,
      instanceRangeAV: 10,
      instanceRangeBV: 10,
      objects: {
        fixed: {
          objectType: "analogValue",
          dataDirection: "uplink",
          assignementMode: "manual",
          instanceNum: 20,
          lorawanPayloadName: "temperature"
        }
      }
    }
  };

  assert.ok(validateConfig(config).some((error) => error.message.includes("overlaps sensor's automatic range")));
});