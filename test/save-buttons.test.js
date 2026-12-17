const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createEditor() {
  const elements = {};
  const handlers = {};
  const document = {
    addEventListener(type, handler) { handlers[type] = handler; },
    querySelector(selector) {
      elements[selector] ||= { innerHTML: "", addEventListener() {} };
      return elements[selector];
    }
  };
  const context = vm.createContext({ document });
  const source = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.lastIndexOf("\ninitializeAuthentication();")), context);
  vm.runInContext(`
    state.config = defaultConfig();
    state.config.connections.bms = defaultConnection();
    state.selectedConnection = "bms";
    state.config.deviceProfiles.sensor = makeDevice("sensor", "bms");
    state.selectedDevice = "sensor";
    state.config.zonesSchedules.zones = [{ scheduleName: "zone", url: "", devices: {} }];
    state.selectedZone = 0;
    renderBmsObjects = () => {};
    previousValuesHtml = () => "";
    updateInstanceRangeTables = () => {};
    restoreTableScroll = () => {};
  `, context);
  return { context, elements, handlers };
}

test("save buttons appear at the requested sections", () => {
  const { context, elements } = createEditor();
  vm.runInContext("renderGlobal(); renderDevice(); renderScheduleGlobal(); renderZone();", context);
  assert.match(elements["#global-form"].innerHTML, /data-action="test-connection">Test<\/button><button class="button button-primary" type="button" data-save-config>Save<\/button>/);
  assert.match(elements["#device-editor"].innerHTML, /data-device-tab-save hidden>[\s\S]*?data-save-config/);
  assert.equal((elements["#device-editor"].innerHTML.match(/data-save-config/g) || []).length, 1);
  const schedule = elements["#schedule-global-editor"].innerHTML;
  assert.equal((schedule.match(/data-conf-key=/g) || []).length, 2);
  assert.equal((schedule.match(/data-save-config/g) || []).length, 2);
  assert.match(elements["#zone-editor"].innerHTML, /<h2>Devices[\s\S]*class="section-save-actions">[\s\S]*data-save-config/);
  vm.runInContext('state.config.zonesSchedules.zones[0].excluded = true; renderZone()', context);
  assert.match(elements["#zone-editor"].innerHTML, /is-zone-excluded[\s\S]*<\/div><div class="section-save-actions">[\s\S]*data-save-config/);
  vm.runInContext('state.config.zonesSchedules.zones[0].configuration = EVENTS_CONF; renderZone()', context);
  assert.doesNotMatch(elements["#zone-editor"].innerHTML, /data-save-config/);
});

test("top and section save buttons call the same save function", async () => {
  const { context, handlers } = createEditor();
  vm.runInContext("var saveCalls = 0; saveConfig = async () => { saveCalls += 1; };", context);
  for (const selector of ["#save-button", "[data-save-config]"]) {
    const target = { closest: (candidate) => candidate.split(",").map((part) => part.trim()).includes(selector) ? target : null };
    await handlers.click({ target });
  }
  assert.equal(vm.runInContext("saveCalls", context), 2);
});

test("existing-schedule zones show only a BACnet schedule ID while preserving the internal zone name", () => {
  const { context, elements } = createEditor();
  vm.runInContext('render = () => renderZone(); renderZone();', context);
  assert.match(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleName"/);
  assert.doesNotMatch(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleID"/);
  vm.runInContext('handleZoneField({ dataset: { zoneField: "configuration" }, value: EVENTS_CONF })', context);
  assert.doesNotMatch(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleName"/);
  assert.match(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleID"/);
  vm.runInContext('handleZoneField({ dataset: { zoneField: "scheduleID" }, type: "number", value: "0" })', context);
  assert.match(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleID" type="number" value="0"/);
  assert.equal(vm.runInContext("state.config.zonesSchedules.zones[0].scheduleName", context), "zone");
  vm.runInContext('handleZoneField({ dataset: { zoneField: "configuration" }, value: ICAL_CONF })', context);
  assert.match(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleName" type="text" value="zone"/);
  assert.doesNotMatch(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleID"/);
});

test("startup tests every saved BMS connection and replaces stale status independently", async () => {
  const { context } = createEditor();
  const requests = [];
  context.URL = URL;
  context.setInterval = () => {};
  context.window = { location: { href: "http://localhost/" } };
  context.fetch = async (url, options) => {
    if (url === "/api/config") return { ok: true, json: async () => ({
      connections: {
        online: { protocol: "bacnet", ipAddress: "10.0.0.1", status: { state: "error" } },
        limited: { protocol: "bacnet", ipAddress: "10.0.0.2" },
        offline: { protocol: "bacnet", ipAddress: "10.0.0.3", status: { state: "ok" } }
      }, deviceProfiles: {}, deviceConnections: {}
    }) };
    return new Promise((resolve) => requests.push({ settings: JSON.parse(options.body), resolve }));
  };
  vm.runInContext(`
    render = () => {}; renderNavigation = () => {}; renderCategoryPage = () => {}; inferNetworkWhenUnsaved = () => {};
    loadMqttSettings = () => {}; loadVersion = () => {}; clearLog = () => {}; refreshMqtt = () => {};
    refreshPayloadCatalog = async () => {};
  `, context);
  await vm.runInContext("initializeApplication()", context);
  await new Promise(setImmediate);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(({ settings }) => settings.ipAddress), ["10.0.0.1", "10.0.0.2", "10.0.0.3"]);
  assert.ok(requests.every(({ settings }) => !("status" in settings)));
  assert.equal(vm.runInContext("state.config.connections.offline.status.state", context), "testing");
  requests[0].resolve({ ok: true, json: async () => ({ message: "Connected" }) });
  requests[1].resolve({ ok: true, json: async () => ({ message: "Connected", warning: "Limited" }) });
  requests[2].resolve({ ok: false, json: async () => ({ error: "Cannot reach the BMS" }) });
  await new Promise(setImmediate);
  assert.equal(vm.runInContext("state.config.connections.online.status.state", context), "ok");
  assert.equal(vm.runInContext("state.config.connections.limited.status.warning", context), "Limited");
  assert.equal(vm.runInContext("state.config.connections.offline.status.error", context), "Cannot reach the BMS");
  assert.equal(vm.runInContext("state.config.connections.offline.status.state", context), "error");
});

test("a newer manual test or edited settings cannot be overwritten by an older startup test", async () => {
  const { context } = createEditor();
  const requests = [];
  context.URL = URL;
  context.window = { location: { href: "http://localhost/" } };
  context.fetch = () => new Promise((resolve) => requests.push(resolve));
  vm.runInContext("render = () => {}; renderNavigation = () => {}; renderCategoryPage = () => {}; showNotice = () => {}; applyConnectionToAssignedDevices = () => {};", context);
  const first = vm.runInContext("testConnection(state.config.connections.bms)", context);
  const manual = vm.runInContext("testConnection(state.config.connections.bms, { notify: true })", context);
  requests[1]({ ok: true, json: async () => ({ message: "Connected" }) });
  await manual;
  requests[0]({ ok: false, json: async () => ({ error: "Old failure" }) });
  await first;
  assert.equal(vm.runInContext("state.config.connections.bms.status.state", context), "ok");

  const pending = vm.runInContext("testConnection(state.config.connections.bms)", context);
  vm.runInContext('setConnectionValue("ipAddress", "10.0.0.10")', context);
  requests[2]({ ok: true, json: async () => ({ message: "Connected" }) });
  await pending;
  assert.equal(vm.runInContext("state.config.connections.bms.status", context), undefined);
});

test("BMS navigation displays testing and failure states without reporting a connection", () => {
  const { context, elements } = createEditor();
  for (const selector of [".rail-title-bms", ".rail-title-lorawan", ".rail-title-zones", "[data-select-view='mqtt']", "#live-logs-button"]) {
    elements[selector] = { classList: { toggle() {} } };
  }
  vm.runInContext('state.config.connections.bms.status = { state: "testing" }; renderNavigation();', context);
  assert.match(elements["#connection-navigation"].innerHTML, /is-connecting" title="Testing"/);
  vm.runInContext('state.config.connections.bms.status = { state: "error", error: "Cannot reach <BMS>" }; renderNavigation();', context);
  assert.match(elements["#connection-navigation"].innerHTML, /is-disconnected" title="Cannot reach &lt;BMS&gt;"/);
});
