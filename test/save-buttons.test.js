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
      elements[selector] ||= {
        innerHTML: "", addEventListener() {}, classList: { toggle() {} },
        setAttribute(name, value) { this[name] = value; },
        focus() { this.focused = true; }
      };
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

test("workspace and login screens work without the removed Edit CONF button", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  const ids = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), (match) => match[1]));
  const elements = {};
  const document = {
    addEventListener() {},
    querySelector(selector) {
      if (!selector.startsWith("#") || !ids.has(selector.slice(1))) return null;
      elements[selector] ||= {
        addEventListener() {},
        focus() {},
        setAttribute(name, value) { this[name] = value; },
        getAttribute(name) { return this[name]; }
      };
      return elements[selector];
    }
  };
  const context = vm.createContext({ document });
  const source = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.lastIndexOf("\ninitializeAuthentication();")), context);

  vm.runInContext("showWorkspace()", context);
  assert.equal(elements["#workspace"].hidden, false);
  assert.equal(elements["#save-button"].hidden, false);
  vm.runInContext("showLoginScreen()", context);
  assert.equal(elements["#workspace"].hidden, true);
  assert.equal(elements["#auth-screen"].hidden, false);
  assert.equal(elements["#save-button"].hidden, true);
});

test("MQTT status updates the sidebar and controls without a header status element", () => {
  const { context, elements } = createEditor();
  const classes = new Set();
  elements["#mqtt-nav-dot"] = {
    classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } }
  };
  for (const [status, dotClass, connectDisabled, disconnectDisabled] of [
    ["connected", "is-connected", true, false],
    ["connecting", "is-connecting", true, false],
    ["disconnected", "is-disconnected", false, true],
    ["error", "is-disconnected", false, false]
  ]) {
    context.testMqttStatus = { state: status };
    vm.runInContext("setMqttStatus(testMqttStatus)", context);
    assert.deepEqual([...classes], [dotClass]);
    assert.equal(elements["#mqtt-connect-button"].disabled, connectDisabled);
    assert.equal(elements["#mqtt-disconnect-button"].disabled, disconnectDisabled);
  }
  assert.equal(elements["#mqtt-state"], undefined);
});

test("MQTT messages can be added and cleared without a raw-message counter", () => {
  const { context, elements } = createEditor();
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.doesNotMatch(html, /id="mqtt-raw-count"/);
  const log = () => ({
    children: [],
    set innerHTML(value) { this.content = value; this.children = []; },
    querySelector() { return null; },
    querySelectorAll() { return this.children; },
    prepend(row) { this.children.unshift(row); }
  });
  elements["#mqtt-raw-log"] = log();
  elements["#mqtt-log"] = log();
  elements["#mqtt-log-count"] = {};
  const originalQuery = context.document.querySelector;
  context.document.querySelector = (selector) => {
    assert.notEqual(selector, "#mqtt-raw-count");
    return originalQuery(selector);
  };
  context.document.createElement = () => ({ append() {}, setAttribute() {}, addEventListener() {} });

  vm.runInContext(`
    clearLog("mqtt-raw-log"); clearLog("mqtt-log");
    appendRawMqttMessage({ timestamp: "2025-01-01T00:00:00Z", topic: "topic", payload: "payload" });
    appendMqttLog({ timestamp: "2025-01-01T00:00:00Z", level: "info", message: "message" });
  `, context);
  assert.equal(elements["#mqtt-raw-log"].children.length, 1);
  assert.equal(elements["#mqtt-log-count"].textContent, "1 entries");
  vm.runInContext('clearLog("mqtt-raw-log"); clearLog("mqtt-log")', context);
  assert.equal(elements["#mqtt-raw-log"].children.length, 0);
  assert.equal(elements["#mqtt-log-count"].textContent, "0 entries");
});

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

test("BMS address and protocol use half-width rows for both protocols", () => {
  const { context, elements } = createEditor();
  for (const protocol of ["bacnet", "restAPIBacnet"]) {
    context.testProtocol = protocol;
    vm.runInContext("state.config.connections.bms.protocol = testProtocol; renderGlobal()", context);
    const form = elements["#global-form"].innerHTML;
    assert.match(form, /class="field-pair field-pair-half"><label class="field"><span>BMS IP address<\/span>/);
    assert.match(form, /class="field-pair field-pair-half"><label class="field"><span>BMS protocol<\/span>/);
    assert.equal(form.includes("REST API model"), protocol === "restAPIBacnet");
  }
});

test("new device profiles use the new prefix and skip existing names", async () => {
  const { context, handlers } = createEditor();
  vm.runInContext(`
    render = () => {};
    state.config.deviceProfiles.loraDeviceA = makeDevice("loraDeviceA", "bms");
    state.config.deviceProfiles["your-new-device-profile-B"] = makeDevice("your-new-device-profile-B", "bms");
  `, context);
  const action = { dataset: { action: "add-device" }, classList: { contains: () => true } };
  const add = () => handlers.click({ target: { closest: (selector) => selector === "[data-action]" ? action : null } });

  await add();
  assert.equal(vm.runInContext("state.selectedDevice", context), "your-new-device-profile-A");
  await add();
  assert.equal(vm.runInContext("state.selectedDevice", context), "your-new-device-profile-C");
  assert.equal(vm.runInContext('Object.hasOwn(state.config.deviceProfiles, "loraDeviceA")', context), true);

  vm.runInContext(`
    for (let code = 68; code <= 90; code++) {
      state.config.deviceProfiles["your-new-device-profile-" + String.fromCharCode(code)] = makeDevice("existing", "bms");
    }
  `, context);
  await add();
  assert.equal(vm.runInContext("state.selectedDevice", context), "your-new-device-profile-AA");
});

test("zones and schedules heading has no global configuration subtitle", () => {
  const { context, elements } = createEditor();
  vm.runInContext(`
    state.selectedView = "schedule-global";
    renderNavigation = () => {}; renderGlobal = () => {}; renderDevice = () => {};
    renderScheduleGlobal = () => {}; renderZone = () => {}; renderCategoryPage = () => {};
    render();
  `, context);
  assert.equal(elements["#page-title"].textContent, "Zones & Schedules");
  assert.equal(elements["#page-description"].textContent, "");
});

test("LoRaWAN section omits its subtitle and uses the updated empty mapping message", () => {
  const { context, elements } = createEditor();
  vm.runInContext(`
    state.selectedView = "devices-home";
    renderNavigation = () => {}; renderGlobal = () => {};
    renderScheduleGlobal = () => {}; renderZone = () => {}; renderCategoryPage = () => {};
    render();
  `, context);
  assert.equal(elements["#page-description"].textContent, "");
  assert.match(elements["#device-editor"].innerHTML, /No correspondence between LoRaWAN payload and BACnet object<\/div>/);
});

test("section information is inside each section and each schedule tab has its own content", () => {
  const { context, elements } = createEditor();
  vm.runInContext(`
    renderNavigation = () => {}; renderGlobal = () => {};
    state.selectedView = "bms-home"; render();
  `, context);
  assert.match(elements["#mqtt-section-info"].innerHTML, /MQTT broker/);
  assert.match(elements["#bms-section-info"].innerHTML, /Building Management System/);
  assert.match(elements["#category-page"].innerHTML, /section-info-button[\s\S]*Building Management System[\s\S]*category-section-image/);
  vm.runInContext('state.selectedView = "devices-home"; renderCategoryPage()', context);
  assert.match(elements["#category-page"].innerHTML, /section-info-button[\s\S]*uplinks[\s\S]*downlinks[\s\S]*category-section-image/);
  assert.match(elements["#device-editor"].innerHTML, /device-card">[\s\S]*section-info-button[\s\S]*uplinks/);

  const schedule = elements["#schedule-global-editor"].innerHTML;
  assert.match(schedule, /data-schedule-tab-panel="icalToScheduleConf"[^>]*>[\s\S]*?section-info-popover-icalToScheduleConf[\s\S]*?LoRaWAN devices present in the zone/);
  assert.match(schedule, /data-schedule-tab-panel="scheduleEventsConf"[^>]*>[\s\S]*?section-info-popover-scheduleEventsConf[\s\S]*?add events to a BACnet schedule object/);
  assert.equal((schedule.match(/data-section-info-button/g) || []).length, 2);

  vm.runInContext('state.config.zonesSchedules.zones[0].configuration = EVENTS_CONF; renderZone()', context);
  assert.match(elements["#zone-editor"].innerHTML, /section-info-button[\s\S]*add events to a BACnet schedule object/);
});

test("section information opens by click and closes by toggle, outside click, close button or Escape", async () => {
  const { context, elements, handlers } = createEditor();
  const closeButton = { focus() { this.focused = true; } };
  const popover = { hidden: true, querySelector: () => closeButton };
  const button = {
    nextElementSibling: popover,
    setAttribute(name, value) { this[name] = value; },
    focus() { this.focused = true; }
  };
  const click = async (selector) => handlers.click({
    target: { closest: (candidate) => candidate === selector ? (candidate === "[data-section-info-button]" ? button : {}) : null }
  });
  assert.equal(popover.hidden, true);
  await click("[data-section-info-button]");
  assert.equal(popover.hidden, false);
  assert.equal(button["aria-expanded"], "true");
  assert.equal(closeButton.focused, true);
  await click("[data-section-info-popover]");
  assert.equal(popover.hidden, false);
  await click("[data-section-info-button]");
  assert.equal(popover.hidden, true);
  assert.equal(button["aria-expanded"], "false");
  await click("[data-section-info-button]");
  await click(null);
  assert.equal(popover.hidden, true);
  await click("[data-section-info-button]");
  await click("[data-section-info-close]");
  assert.equal(popover.hidden, true);
  assert.equal(button.focused, true);
  button.focused = false;
  await click("[data-section-info-button]");
  let prevented = false;
  handlers.keydown({ key: "Escape", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(popover.hidden, true);
  assert.equal(button.focused, true);
  await click("[data-section-info-button]");
  elements["#schedule-global-editor"] = { contains: (element) => element === button };
  vm.runInContext("selectScheduleTab(EVENTS_CONF)", context);
  assert.equal(popover.hidden, true);
  assert.equal(button["aria-expanded"], "false");
});

test("schedule default settings panels start closed and expand independently across renders", async () => {
  const { context, elements, handlers } = createEditor();
  const render = () => {
    vm.runInContext("renderScheduleGlobal()", context);
    return elements["#schedule-global-editor"].innerHTML;
  };
  const expanded = (html, key) => {
    const match = html.match(new RegExp(`data-advanced-key="${key}" aria-expanded="(true|false)"`));
    assert.ok(match, `missing panel ${key}`);
    return match[1] === "true";
  };
  const keys = ["icalToScheduleConf:basic", "global", "scheduleEventsConf:basic", "global-events"];
  let html = render();
  assert.doesNotMatch(html, /Global configuration [12]/);
  assert.equal((html.match(/Default basic settings/g) || []).length, 2);
  assert.equal((html.match(/Default advanced settings/g) || []).length, 2);
  for (const section of html.split('class="config-section schedule-section schedule-global-config"').slice(1)) {
    assert.ok(section.indexOf("Default basic settings") < section.indexOf("Default advanced settings"));
    assert.ok(section.indexOf("Default advanced settings") < section.indexOf("Message logs"));
  }
  for (const key of keys) assert.equal(expanded(html, key), false);

  const toggle = async (key, isExpanded) => {
    const body = {};
    const card = { querySelector: () => body, classList: { toggle() {} } };
    const button = {
      dataset: { panelToggle: "advanced", advancedKey: key },
      getAttribute: () => String(isExpanded),
      setAttribute() {},
      querySelector: () => ({}),
      closest: () => card
    };
    await handlers.click({ target: { closest: (selector) => selector === "[data-panel-toggle]" ? button : null } });
    assert.equal(body.hidden, isExpanded);
  };
  await toggle(keys[0], false);
  await toggle(keys[1], false);
  await toggle(keys[2], false);
  html = render();
  assert.deepEqual(keys.map((key) => expanded(html, key)), [true, true, true, false]);
  await toggle(keys[0], true);
  html = render();
  assert.deepEqual(keys.map((key) => expanded(html, key)), [false, true, true, false]);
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
  assert.doesNotMatch(elements["#zone-editor"].innerHTML, /Global configuration applied to this zone|data-zone-field="configuration"/);
  vm.runInContext('handleZoneField({ dataset: { zoneField: "configuration" }, value: EVENTS_CONF })', context);
  assert.doesNotMatch(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleName"/);
  assert.match(elements["#zone-editor"].innerHTML, /data-zone-field="scheduleID"/);
  assert.doesNotMatch(elements["#zone-editor"].innerHTML, /Global configuration applied to this zone|data-zone-field="configuration"/);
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

test("BMS sidebar aggregates tested connection states without treating unknown as connected", () => {
  const { context, elements } = createEditor();
  for (const selector of [".rail-title-bms", ".rail-title-lorawan", ".rail-title-zones", "[data-select-view='mqtt']", "#live-logs-button"]) {
    elements[selector] = { classList: { toggle() {} } };
  }
  const classes = new Set();
  const dot = elements["#bms-nav-dot"] = {
    classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } },
    setAttribute(name, value) { this[name] = value; }
  };
  const check = (connections, expectedClass, label) => {
    context.testConnections = connections;
    vm.runInContext("state.config.connections = testConnections; renderNavigation();", context);
    assert.deepEqual([...classes], expectedClass ? [expectedClass] : []);
    assert.equal(dot.title, label);
    assert.equal(dot["aria-label"], label);
  };
  check({}, null, "No BMS connections configured");
  check({ a: { status: { state: "ok" } }, b: { status: { state: "limited" } } }, "is-connected", "All BMS connections connected");
  check({ a: { status: { state: "error" } }, b: { status: { state: "error" } } }, "is-disconnected", "All BMS connections disconnected");
  check({ a: { status: { state: "ok" } }, b: { status: { state: "error" } } }, "is-connecting", "Some BMS connections connected and some disconnected");
  check({ a: { status: { state: "ok" } }, b: { status: { state: "testing" } } }, null, "BMS connection status pending or unknown");
  check({ a: {} }, null, "BMS connection status pending or unknown");
});

test("BMS connection cards reflect the actual connection-test states", () => {
  const { context, elements } = createEditor();
  vm.runInContext(`
    state.selectedView = "bms-home";
    state.config.connections = {
      online: { status: { state: "ok" } },
      offline: { status: { state: "error" } },
      pending: { status: { state: "testing" } },
      untested: {}
    };
    renderCategoryPage();
  `, context);
  const html = elements["#category-page"].innerHTML;
  assert.match(html, /data-select-connection="online"[\s\S]*?category-list-status is-connected" title="Connected"/);
  assert.match(html, /data-select-connection="offline"[\s\S]*?category-list-status is-disconnected" title="Disconnected"/);
  assert.match(html, /data-select-connection="pending"[\s\S]*?category-list-status is-connecting" title="Testing"/);
  assert.match(html, /data-select-connection="untested"[\s\S]*?category-list-status " title="Not tested"/);
});
