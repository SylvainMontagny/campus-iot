const test = require("node:test");
const assert = require("node:assert/strict");
const { createDefaultZonesSchedules, validateZonesSchedules, resolveZones, applyAdeUrlSuffix, findDuplicateIcalUrls } = require("../src/zones-schedules/configuration");
const { buildSpecialEvents } = require("../src/zones-schedules/service");

const deviceProfiles = {
  valve: {
    identity: { maxDevNum: 10 },
    controller: { connectionName: "bms" },
    bacnet: { objects: { setpoint: { dataDirection: "downlink" }, temperature: { dataDirection: "uplink" } } }
  }
};
const connections = { bms: { protocol: "restAPIBacnet", ipAddress: "192.168.1.10" } };

function makeData(zone = {}) {
  const data = createDefaultZonesSchedules();
  data.zones.push({
    scheduleName: "8D-120", connectionName: "bms", url: "https://example.org/a.ics",
    devices: { valve: { deviceNums: [1, 2], AVToBindName: "setpoint" } }, ...zone
  });
  return data;
}

test("all devices of an iCal zone must use the same BMS connection", () => {
  const otherConnections = { ...connections, other: { protocol: "bacnet", ipAddress: "10.0.0.2" } };
  const profiles = { ...deviceProfiles, valve2: { ...deviceProfiles.valve, controller: { connectionName: "other" } } };
  const data = makeData();
  data.zones[0].devices.valve2 = { deviceNums: [1], AVToBindName: "setpoint" };
  const errors = validateZonesSchedules(data, { deviceProfiles: profiles, connections: otherConnections });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].standalone, true);
  assert.match(errors[0].message, /devices use different BMS connections \(bms, other\)/);
});

test("an iCal zone takes its BMS connection from its devices", () => {
  const data = makeData({ connectionName: undefined });
  assert.deepEqual(validateZonesSchedules(data, { deviceProfiles, connections }), []);
  assert.equal(resolveZones(data, deviceProfiles)[0].connectionName, "bms");
});

test("scheduleAV instances must not overlap the analog value range of a device profile", () => {
  const profiles = {
    valve: { ...deviceProfiles.valve, bacnet: { offsetAV: 10000, instanceRangeAV: 10, objects: { setpoint: { dataDirection: "downlink", objectType: "analogValue", assignementMode: "auto", instanceNum: 0 } } } }
  };
  const data = makeData();
  data.icalToScheduleConf.scheduleInstanceRange = [0, 9];
  data.icalToScheduleConf.scheduleAVInstanceOffset = 10010;
  const errors = validateZonesSchedules(data, { deviceProfiles: profiles, connections });
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /scheduleAV instances 10010 to 10019 .*overlap the analog value range 10000 to 10099/);

  data.icalToScheduleConf.scheduleAVInstanceOffset = 10099;
  assert.equal(validateZonesSchedules(data, { deviceProfiles: profiles, connections }).length, 1);
  data.icalToScheduleConf.scheduleAVInstanceOffset = 10100;
  assert.deepEqual(validateZonesSchedules(data, { deviceProfiles: profiles, connections }), []);
  // the zone itself only uses 10005 but the whole range 10001-10010 is reserved
  data.icalToScheduleConf.scheduleAVInstanceOffset = 10001;
  assert.equal(validateZonesSchedules(data, { deviceProfiles: profiles, connections }).length, 1);
  data.icalToScheduleConf.scheduleAVInstanceOffset = 10000;
  assert.equal(validateZonesSchedules(data, { deviceProfiles: profiles, connections }).length, 1);
  data.icalToScheduleConf.scheduleAVInstanceOffset = 9990;
  assert.deepEqual(validateZonesSchedules(data, { deviceProfiles: profiles, connections }), []);
  data.icalToScheduleConf.scheduleAVInstanceOffset = 9991;
  assert.equal(validateZonesSchedules(data, { deviceProfiles: profiles, connections }).length, 1);
});

test("a profile with zero devices reserves no automatic scheduleAV range", () => {
  const data = makeData();
  data.icalToScheduleConf.scheduleInstanceRange = [0, 9];
  data.icalToScheduleConf.scheduleAVInstanceOffset = 10000;
  const profiles = {
    valve: { ...deviceProfiles.valve, identity: { maxDevNum: 0 }, bacnet: { offsetAV: 10005, instanceRangeAV: 10, objects: { setpoint: { dataDirection: "downlink", assignementMode: "auto" } } } }
  };
  const errors = validateZonesSchedules(data, { deviceProfiles: profiles, connections });
  assert.ok(errors.some((error) => error.path.endsWith("deviceNums")));
  assert.ok(!errors.some((error) => error.message.includes("overlap the analog value range")));
});

test("scheduleAV instances must not use a manual analog value instance, and native BMS zones have no scheduleAV", () => {
  const profiles = {
    valve: { ...deviceProfiles.valve, bacnet: { offsetAV: 0, instanceRangeAV: 1, objects: { setpoint: { dataDirection: "downlink", objectType: "analogValue", assignementMode: "manual", instanceNum: 10000 } } } }
  };
  const data = makeData();
  data.icalToScheduleConf.scheduleInstanceRange = [0, 9];
  data.icalToScheduleConf.scheduleAVInstanceOffset = 9995;
  const errors = validateZonesSchedules(data, { deviceProfiles: profiles, connections });
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /manual analog value 'setpoint'/);
  const nativeConnections = { bms: { protocol: "bacnet", ipAddress: "192.168.1.10" } };
  assert.deepEqual(validateZonesSchedules(data, { deviceProfiles: profiles, connections: nativeConnections }), []);
});

test("an iCal zone without devices is an error", () => {
  const errors = validateZonesSchedules(makeData({ devices: {} }), { deviceProfiles, connections });
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Zone 8D-120: it has no device/);
  assert.equal(errors[0].standalone, true);
});

test("a complete zone configuration is valid", () => {
  assert.deepEqual(validateZonesSchedules(makeData(), { deviceProfiles, connections }), []);
});

test("zone device numbers range from zero to one below the device count", () => {
  const data = makeData({ devices: { valve: { deviceNums: [0, 9], AVToBindName: "setpoint" } } });
  assert.deepEqual(validateZonesSchedules(data, { deviceProfiles, connections }), []);
  for (const number of [-1, 10]) {
    data.zones[0].devices.valve.deviceNums = [number];
    assert.match(validateZonesSchedules(data, { deviceProfiles, connections })[0].message, /from 0 to 9/);
  }
  const profiles = structuredClone(deviceProfiles);
  profiles.valve.identity.maxDevNum = 0;
  data.zones[0].devices.valve.deviceNums = [0];
  assert.match(validateZonesSchedules(data, { deviceProfiles: profiles, connections })[0].message, /does not allow any device numbers/);
});

test("a missing BMS connection of the devices names the zone in a standalone message", () => {
  const errors = validateZonesSchedules(makeData(), { deviceProfiles, connections: {} });
  const [error] = errors.filter((item) => item.path === "zonesSchedules.zones.0.connectionName");
  assert.equal(error.message, "BMS connection for zone 8D-120 doesn't exist");
  assert.equal(error.standalone, true);
});

test("invalid zones are reported with their path", () => {
  const data = makeData({ devices: { valve: { deviceNums: [11], AVToBindName: "temperature" } } });
  const paths = validateZonesSchedules(data, { deviceProfiles, connections }).map((error) => error.path);
  assert.deepEqual(paths.sort(), [
    "zonesSchedules.zones.0.devices.valve.AVToBindName",
    "zonesSchedules.zones.0.devices.valve.deviceNums"
  ]);
});

test("device numbers cannot be shared between zones", () => {
  const data = makeData();
  data.zones.push({ ...structuredClone(data.zones[0]), scheduleName: "8D-121" });
  const errors = validateZonesSchedules(data, { deviceProfiles, connections });
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /more than once/);
});

test("log options must be booleans", () => {
  const data = makeData();
  data.icalToScheduleConf.logs.scheduleAVUpdate = "yes";
  const errors = validateZonesSchedules(data, { deviceProfiles, connections });
  assert.deepEqual(errors.map((error) => error.path), ["zonesSchedules.icalToScheduleConf.logs"]);
});

test("zones inherit the global defaults and get consecutive schedule instances", () => {
  const data = makeData({ valueOccupied: 21 });
  data.icalToScheduleConf.scheduleInstanceRange = [5, 50];
  const [zone] = resolveZones(data);
  assert.equal(zone.scheduleID, 5);
  assert.equal(zone.valueOccupied, 21);
  assert.equal(zone.valueUnOccupied, 15);
  assert.equal(zone.timeZone, "Europe/Paris");
});

test("ADE suffix is appended or replaced only when enabled", () => {
  const now = new Date("2025-01-01T10:00:00Z");
  const base = { addSuffixToAdeURL: true, nbrDaysPreview: 10 };
  assert.equal(applyAdeUrlSuffix({ ...base, url: "https://x/a?b=1" }, now), "https://x/a?b=1&lastDate=2025-01-11");
  assert.equal(applyAdeUrlSuffix({ ...base, url: "https://x/a?b=1&lastDate=2020-01-01" }, now), "https://x/a?b=1&lastDate=2025-01-11");
  assert.equal(applyAdeUrlSuffix({ ...base, url: "https://x/a" }, now), "https://x/a?lastDate=2025-01-11");
  assert.equal(applyAdeUrlSuffix({ ...base, url: "https://x/a?lastDate=old&b=1#test" }, now), "https://x/a?lastDate=2025-01-11&b=1#test");
  assert.equal(applyAdeUrlSuffix({ ...base, addSuffixToAdeURL: false, url: "https://x/a" }, now), "https://x/a");
});

test("resolveZones applies the ADE suffix from the defaults", () => {
  const data = makeData({ url: "https://x/a?b=1" });
  data.icalToScheduleConf.defaults.addSuffixToAdeURL = true;
  const [zone] = resolveZones(data);
  assert.match(zone.url, /^https:\/\/x\/a\?b=1&lastDate=\d{4}-\d{2}-\d{2}$/);
});

test("zones sharing an iCal URL are reported by name", () => {
  const zones = [
    { scheduleName: "A", url: "https://x/a.ics" },
    { scheduleName: "B", url: " https://x/a.ics" },
    { scheduleName: "C", url: "https://x/c.ics" }
  ];
  assert.deepEqual(findDuplicateIcalUrls(zones), ["Zones A, B use the same iCal URL: https://x/a.ics"]);
  assert.deepEqual(findDuplicateIcalUrls(zones.slice(1)), []);
});

test("zones adding events to a BACnet schedule need a schedule ID but no devices", () => {
  const data = makeData({ configuration: "scheduleEventsConf", scheduleID: 120, devices: undefined });
  assert.deepEqual(validateZonesSchedules(data, { deviceProfiles, connections }), []);

  data.zones[0].scheduleID = "";
  assert.deepEqual(validateZonesSchedules(data, { deviceProfiles, connections }).map((error) => error.path), ["zonesSchedules.zones.0.scheduleID"]);
});

test("a BACnet schedule ID cannot be reused but may fall in the ical range", () => {
  const data = makeData();
  data.zones.push({ scheduleName: "A", configuration: "scheduleEventsConf", connectionName: "bms", url: "https://example.org/b.ics", scheduleID: 3 });
  data.zones.push({ scheduleName: "B", configuration: "scheduleEventsConf", connectionName: "bms", url: "https://example.org/c.ics", scheduleID: 200 });
  data.zones.push({ scheduleName: "C", configuration: "scheduleEventsConf", connectionName: "bms", url: "https://example.org/d.ics", scheduleID: 200 });
  const paths = validateZonesSchedules(data, { deviceProfiles, connections }).map((error) => error.path);
  assert.deepEqual(paths, ["zonesSchedules.zones.3.scheduleID"]);
});

test("more ical zones than the schedule instance range allows is an error", () => {
  const data = makeData();
  data.icalToScheduleConf.scheduleInstanceRange = [0, 0];
  const zone = data.zones[0];
  data.zones.push({ ...structuredClone(zone), scheduleName: "Extra", url: "https://example.org/extra.ics" });
  const errors = validateZonesSchedules(data, { deviceProfiles, connections }).filter((error) => /Too many zones/.test(error.message));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Too many zones: 2 zones .* 0 to 0 only allows 1/);
});

test("both BACnet and REST API BACnet connections are accepted", () => {
  const data = makeData();
  assert.deepEqual(validateZonesSchedules(data, { deviceProfiles, connections: { bms: { protocol: "bacnet", ipAddress: "10.0.0.1" } } }), []);
  assert.equal(validateZonesSchedules(data, { deviceProfiles, connections: { bms: { protocol: "other", ipAddress: "10.0.0.1" } } }).length, 1);
});

test("zones of the events configuration use their own defaults and keep their schedule ID", () => {
  const data = makeData();
  data.scheduleEventsConf.defaults.valueOccupied = 21;
  data.zones.push({ scheduleName: "E", configuration: "scheduleEventsConf", connectionName: "bms", url: "https://example.org/e.ics", scheduleID: 77 });
  const [ical, events] = resolveZones(data);
  assert.equal(ical.valueOccupied, 19);
  assert.equal(ical.scheduleID, 0);
  assert.equal(events.valueOccupied, 21);
  assert.equal(events.scheduleID, 77);
});

test("the events configuration has no ScheduleAV or instance range settings", () => {
  const data = makeData();
  assert.equal(data.scheduleEventsConf.logs.scheduleAVUpdate, undefined);
  assert.equal(data.scheduleEventsConf.scheduleInstanceRange, undefined);
});

test("grouped events are merged per day with the configured offsets", () => {
  const zone = { ...resolveZones(makeData())[0], groupEvents: true, timeOffsetBeforeStart: 60, timeOffsetBeforeEnd: 30, eventsToDiscard: ["SKIP"] };
  const events = [
    { start: new Date("2030-01-07T09:00:00Z"), end: new Date("2030-01-07T10:00:00Z"), summary: "A", description: "" },
    { start: new Date("2030-01-07T13:00:00Z"), end: new Date("2030-01-07T15:00:00Z"), summary: "B", description: "" },
    { start: new Date("2030-01-07T11:00:00Z"), end: new Date("2030-01-07T12:00:00Z"), summary: "C", description: "SKIP" }
  ];
  const special = buildSpecialEvents(zone, events);
  assert.equal(Object.keys(special).length, 1);
  assert.equal(special[1].name, "A, B");
  assert.equal(special[1].transitions[1].time, "09:00:00"); // 10:00 Paris - 1 h
  assert.equal(special[1].transitions[2].time, "15:30:00"); // 16:00 Paris - 30 min
  assert.equal(special[1].transitions[1].value, 19);
});
