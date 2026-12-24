const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createEditorContext() {
  const container = { innerHTML: "", addEventListener() {} };
  const handlers = {};
  const document = {
    addEventListener(type, handler) { handlers[type] = handler; },
    querySelector() { return container; }
  };
  const context = vm.createContext({ document });
  const source = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.lastIndexOf("\ninitializeAuthentication();")), context);
  vm.runInContext(`
    updateInstanceRangeTables = () => {};
    restoreTableScroll = () => {};
  `, context);
  return { context, container, handlers, document };
}

test("new device profiles render an empty name field beside the maximum device count", () => {
  const { context, container } = createEditorContext();
  vm.runInContext(`
    state.config = {
      connections: {}, deviceConnections: {},
      deviceProfiles: {
        loraDeviceA: {
          identity: {}, controller: { debug: [] }, lorawan: { networkServer: "tts" },
          bacnet: { objects: {}, offsetAV: 0, offsetBV: 0, instanceRangeAV: 10, instanceRangeBV: 0 }
        }
      }
    };
    state.selectedDevice = "loraDeviceA";
    state.newDeviceProfiles.add("loraDeviceA");
    state.lorawanPayloadCatalog = { sensor: ["temperature"] };
    renderDevice();
  `, context);

  assert.match(container.innerHTML, /class="field-pair"><div><label class="field"><span>Device profile name<\/span><input[^>]*value=""[^>]*list="device-profile-options"[\s\S]*?<\/div><label class="field"><span>How many LoRaWAN devices\?<\/span>/);
  assert.match(container.innerHTML, /<datalist id="device-profile-options"><option value="sensor"><\/option><\/datalist>/);
});

test("new BACnet objects render empty half-width payload and object name fields", () => {
  const { context } = createEditorContext();
  const html = vm.runInContext(`
    state.selectedDevice = "loraDeviceA";
    state.config = {
      deviceProfiles: {
        loraDeviceA: { bacnet: { objects: { "object-1": { dataDirection: "uplink", objectType: "analogValue", assignementMode: "auto" } } } }
      }
    };
    state.newObjects.add("loraDeviceA::object-1");
    state.lorawanPayloadCatalog = { loraDeviceA: ["temperature"] };
    renderObject("object-1", state.config.deviceProfiles.loraDeviceA.bacnet.objects["object-1"]);
  `, context);

  assert.match(html, /class="field-row field-half"><label class="field"><span>LoRaWAN payload name<\/span><input[^>]*value=""[^>]*list="lorawan-payload-names-/);
  assert.match(html, /<span>BACnet object name<\/span><input[^>]*value=""/);
});

test("offers nested Requea paths in the payload name datalist", () => {
  const { context } = createEditorContext();
  const html = vm.runInContext(`
    state.selectedDevice = "usmb-valve";
    state.config = { deviceProfiles: {
      "usmb-valve": { bacnet: { objects: {
        temperature: { dataDirection: "uplink", objectType: "analogValue", assignementMode: "auto" }
      } } }
    } };
    state.lorawanPayloadCatalog = {
      "usmb-valve": ["data[0].valveTemperature", "data[0].valveSetpoint"]
    };
    renderObject("temperature", state.config.deviceProfiles["usmb-valve"].bacnet.objects.temperature);
  `, context);

  assert.match(html, /<option value="data\[0\]\.valveTemperature"><\/option>/);
  assert.match(html, /<option value="data\[0\]\.valveSetpoint"><\/option>/);
});

test("device profile message logs render the class C downlink option", () => {
  const { context, container } = createEditorContext();
  vm.runInContext(`
    state.config = {
      connections: {}, deviceConnections: {},
      deviceProfiles: {
        sensor: {
          identity: {}, controller: { debug: ["classCDownlink"] }, lorawan: { class: "C", networkServer: "tts" },
          bacnet: { objects: {}, offsetAV: 0, offsetBV: 0, instanceRangeAV: 10, instanceRangeBV: 0 }
        }
      }
    };
    state.selectedDevice = "sensor";
    renderDevice();
  `, context);
  assert.match(container.innerHTML, /data-debug="classCDownlink" checked><span>Class C downlink<\/span>/);
});

test("device profile places AV and BV availability tables before their respective fields", () => {
  const { context, container } = createEditorContext();
  vm.runInContext(`
    state.config = {
      connections: {}, deviceConnections: {},
      deviceProfiles: {
        sensor: {
          identity: { maxDevNum: 10 }, controller: { debug: [] }, lorawan: { class: "A", networkServer: "tts" },
          bacnet: { objects: {}, offsetAV: 0, offsetBV: 0, instanceRangeAV: 10, instanceRangeBV: 0 }
        }
      }
    };
    state.selectedDevice = "sensor";
    renderDevice();
  `, context);
  const html = container.innerHTML;
  const positions = ["AV instance availability", "Where is your first AV instance number?", "How many AV object for each device?", "BV instance availability", "Where is your first BV instance number?", "How many BV object for each device?"].map((text) => html.indexOf(text));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  for (const [label, type] of [["Analog values", "AV"], ["Binary values", "BV"]]) {
    const section = html.match(new RegExp(`<details class="instance-type-options"><summary>${label}</summary>([\\s\\S]*?)</details>`));
    assert.ok(section);
    assert.match(section[1], new RegExp(`data-path="bacnet.offset${type}"`));
    assert.match(section[1], new RegExp(`data-path="bacnet.instanceRange${type}"`));
    assert.match(section[1], new RegExp(`data-instance-availability="${type}"`));
  }
});

test("profile section groups settings, object mappings and BMS objects into tabs", () => {
  const { context, container } = createEditorContext();
  vm.runInContext(`
    state.config = { connections: {}, deviceConnections: {}, deviceProfiles: {
      sensor: {
        identity: { maxDevNum: 10 }, controller: { debug: [] }, lorawan: { class: "A", networkServer: "tts" },
        bacnet: { objects: { temperature: makeObject() }, offsetAV: 0, offsetBV: 0, instanceRangeAV: 10, instanceRangeBV: 0 }
      }
    } };
    state.selectedDevice = "sensor";
    state.expandedObjects["sensor::temperature"] = true;
    renderDevice();
  `, context);
  const html = container.innerHTML;
  const tabs = [["lorawan", "LoRaWAN"], ["mapping", "LoRaWAN to BACnet"], ["bacnet", "BACnet"], ["overview", "Overview"]];
  for (const [index, [key, label]] of tabs.entries()) {
    const separator = index ? '<span class="device-tab-separator" aria-hidden="true">›</span>' : "";
    assert.match(html, new RegExp(`role="tab" id="device-tab-${key}"[^>]*>${separator}${label}</button>`));
  }
  const positions = tabs.map(([key]) => html.indexOf(`id="device-tab-${key}"`));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  const content = (key) => {
    const start = html.indexOf(`<div role="tabpanel" id="device-tab-panel-${key}"`);
    const nextPanel = html.indexOf('<div role="tabpanel"', start + 1);
    const end = nextPanel === -1 ? html.indexOf('<button class="button button-primary" type="button" data-device-tab-next', start) : nextPanel;
    return html.slice(start, end);
  };
  const debugOptions = content("overview").match(/<details class="profile-debug-options">\s*<summary>Debug options<\/summary>([\s\S]*?)<\/details>/);
  assert.ok(debugOptions);
  for (const label of ["Message logs", "Print device object", "Print previousValues object"]) {
    assert.ok(debugOptions[1].includes(label));
    assert.ok(!content("lorawan").includes(label));
  }
  for (const key of ["all", "up", "down", "classCDownlink", "creation", "txTime", "deviceMqtt", "deviceUplink", "deviceDownlink", "previousValuesMqtt"]) {
    assert.ok(debugOptions[1].includes(`data-debug="${key}"`));
  }
  for (const [tab, title, image] of [
    ["lorawan", "Tell us more about your LoRaWAN devices", "lorawan-config2.png"],
    ["mapping", "Let&#39;s map LoRaWAN payloads to BACnet objects", "lorawan-to-bacnet-config2.png"],
    ["bacnet", "Which BMS would you like to connect?", "bacnet-config2.png"],
    ["overview", "Let&#39;s recap!", "overview2.png"]
  ]) {
    assert.ok(content(tab).includes(title));
    assert.ok(content(tab).includes(`src="/images/${image}"`));
  }
  for (const label of ["Device profile name", "LoRaWAN class", "How many LoRaWAN devices?", "Flush downlink queue"]) {
    assert.ok(content("lorawan").includes(label));
  }
  for (const label of ["Where is your first AV instance number?", "How many AV object for each device?", "AV instance availability", "Where is your first BV instance number?", "How many BV object for each device?", "BV instance availability", "Instance range recap &amp; Test zone"]) {
    assert.ok(content("mapping").includes(label));
  }
  assert.ok(content("bacnet").includes("Which BMS ?"));
  assert.match(content("bacnet"), /class="field-row field-half profile-bms-connection"><label class="field"><span>Which BMS \?<\/span>/);
  assert.match(content("mapping"), /LoRaWAN payloads <svg class="mapping-direction-icon"[\s\S]*?<\/svg> BACnet objects mapping/);
  assert.match(content("mapping"), /class="profile-tab-top-actions"><button[^>]*data-device-tab-next>Next<\/button>/);
  assert.match(content("mapping"), /data-action="add-object"/);
  assert.match(content("mapping"), /data-panel-toggle="object" data-object-name="temperature" aria-expanded="true"/);
  assert.match(content("mapping"), /data-action="delete-object"/);
  assert.doesNotMatch(content("mapping"), /data-save-config/);
  assert.doesNotMatch(content("bacnet"), /Objects on the BMS/);
  assert.match(content("bacnet"), /data-action="get-profile-bms-objects"/);
  assert.doesNotMatch(content("bacnet"), /Press "Get BMS objects"/);
  assert.doesNotMatch(content("mapping"), /Objects on the BMS/);
  assert.doesNotMatch(content("bacnet"), /BACnet objects mapping/);
  assert.doesNotMatch(content("lorawan"), /Which BMS \?|Where is your first AV instance number\?/);
  assert.doesNotMatch(content("mapping"), /<span>(Which BMS \?|Device profile name)<\/span>/);
  assert.match(html, /id="device-config-panel" class="device-card-body">/);
  assert.doesNotMatch(html, /<h2>Device profile configuration<\/h2>/);
  assert.doesNotMatch(html, /data-panel-toggle="device"/);
  assert.match(html, /data-action="delete-device"/);
  const header = html.slice(html.indexOf('<div class="device-profile-summary">'), html.indexOf('<button class="button button-danger-quiet"'));
  assert.match(header, /<strong>sensor<\/strong>/);
  assert.doesNotMatch(header, /DEVICE PROFILE/);
  assert.doesNotMatch(header, /mono-tag|panel-summary-count|CLASS A|TTS|1 objects/);
  assert.match(html, /data-device-tab-next>Next<\/button>/);
  assert.match(html, /data-device-tab-save hidden>[\s\S]*?data-save-config/);
});

test("changing debug options updates the profile without closing the section", () => {
  const { context, handlers } = createEditorContext();
  vm.runInContext(`
    state.config = { deviceProfiles: { sensor: { controller: { debug: ["up"] } } } };
    state.selectedDevice = "sensor";
    renderDevice = () => { throw new Error("Debug section was rebuilt"); };
  `, context);
  const change = (key, checked) => handlers.change({
    target: { dataset: { debug: key }, checked, matches: (selector) => selector === "#device-editor [data-debug]" }
  });
  change("all", true);
  change("up", false);
  change("deviceMqtt", true);
  assert.deepEqual(Array.from(vm.runInContext("state.config.deviceProfiles.sensor.controller.debug", context)), ["all", "deviceMqtt"]);
  change("all", false);
  assert.deepEqual(Array.from(vm.runInContext("state.config.deviceProfiles.sensor.controller.debug", context)), ["deviceMqtt"]);
});

test("profile tabs navigate without rebuilding fields and retain selection after rename", async () => {
  const { context, container, handlers } = createEditorContext();
  const keys = ["lorawan", "mapping", "bacnet", "overview"];
  const buttons = keys.map((key) => ({
    dataset: { deviceTab: key },
    setAttribute(name, value) { this[name] = value; },
    focus() { this.focused = true; }
  }));
  const panels = keys.map((key) => ({ dataset: { deviceTabPanel: key } }));
  const next = { hidden: false };
  const save = { hidden: true };
  const overview = { innerHTML: "" };
  container.querySelectorAll = (selector) => selector === "[data-device-tab]" ? buttons : panels;
  container.querySelector = (selector) => selector === "[data-device-tab-next-bottom]" ? next : selector === "[data-profile-overview]" ? overview : save;
  vm.runInContext(`
    state.config = { connections: {}, deviceConnections: { sensor: "" }, deviceProfiles: {
      sensor: {
        identity: { maxDevNum: 10 }, controller: { debug: [] }, lorawan: { class: "A", networkServer: "tts" },
        bacnet: { objects: {}, offsetAV: 0, offsetBV: 0, instanceRangeAV: 10, instanceRangeBV: 0 }
      }
    } };
    state.selectedDevice = "sensor";
    renderDevice();
  `, context);
  const before = container.innerHTML;
  const click = async (selector, element) => handlers.click({
    target: { closest: (candidate) => candidate === selector ? element : null }
  });
  await click("[data-device-tab-next]", next);
  assert.equal(vm.runInContext('state.deviceProfileTabs.sensor', context), "mapping");
  assert.equal(buttons[1]["aria-selected"], "true");
  assert.equal(buttons[1].tabIndex, 0);
  assert.equal(panels[1].hidden, false);
  assert.equal(panels[0].hidden, true);
  assert.equal(container.innerHTML, before);
  const topNext = {};
  await click("[data-device-tab-next]", topNext);
  assert.equal(vm.runInContext('state.deviceProfileTabs.sensor', context), "bacnet");
  assert.equal(next.hidden, false);
  vm.runInContext(`
    state.config.deviceProfiles.sensor.lorawan.class = "C";
    state.config.deviceProfiles.sensor.identity.maxDevNum = 17;
    state.config.deviceConnections.sensor = "North BMS";
    state.config.deviceProfiles.sensor.bacnet.objects.temperature = { lorawanPayloadName: "temp", dataDirection: "uplink", objectType: "analogValue", assignementMode: "auto", instanceNum: 3 };
  `, context);
  await click("[data-device-tab-next]", next);
  assert.equal(next.hidden, true);
  assert.equal(save.hidden, false);
  assert.equal(panels[3].hidden, false);
  assert.match(overview.innerHTML, /17 Class C LoRaWAN Devices/);
  assert.match(overview.innerHTML, /BACnet controller is &quot;North BMS&quot;/);
  assert.match(overview.innerHTML, /temp[\s\S]*Uplink[\s\S]*temperature \[AV\]\[3\]/);
  let prevented = false;
  handlers.keydown({ target: { closest: () => buttons[3] }, key: "ArrowRight", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(vm.runInContext('state.deviceProfileTabs.sensor', context), "lorawan");
  assert.equal(next.hidden, false);
  assert.equal(buttons[0].focused, true);
  await click("[data-device-tab]", buttons[1]);
  vm.runInContext('renameDevice("sensor", "renamed"); renderDevice()', context);
  assert.match(container.innerHTML, /id="device-tab-mapping"[^>]*aria-selected="true"/);
  assert.match(container.innerHTML, /id="device-tab-panel-mapping"[^>]*data-device-tab-panel="mapping">/);
});

test("profile overview shows escaped payload mappings with their direction and BMS connection", () => {
  const { context } = createEditorContext();
  vm.runInContext(`
    state.config = { deviceConnections: { sensor: "BMS <1>" }, deviceProfiles: {
      sensor: {
        identity: { maxDevNum: 0 }, lorawan: { class: "B" }, bacnet: { objects: {
          "temperature<AV>": { lorawanPayloadName: "temp<sensor>", dataDirection: "uplink", objectType: "analogValue", assignementMode: "auto", instanceNum: 0 },
          setpoint: { lorawanPayloadName: "valve", dataDirection: "downlink", objectType: "binaryValue", assignementMode: "manual", instanceNum: 25 },
          "object-3": { lorawanPayloadName: "", dataDirection: "uplink" }
        } }
      }
    } };
    state.newObjects.add("sensor::object-3");
  `, context);
  const html = vm.runInContext('profileOverviewHtml("sensor")', context);
  assert.match(html, /0 Class B LoRaWAN Devices/);
  assert.match(html, /BACnet controller is &quot;BMS &lt;1&gt;&quot;/);
  assert.doesNotMatch(html, /<h4>Payload mappings<\/h4>/);
  assert.match(html, /temp&lt;sensor&gt;[\s\S]*?Uplink<span class="profile-overview-arrow uplink"[\s\S]*?temperature&lt;AV&gt; \[AV\]\[0\]/);
  assert.match(html, /valve[\s\S]*?Downlink<span class="profile-overview-arrow downlink"[\s\S]*?setpoint \[BV\]\[Instance 25\]/);
  assert.match(html, /Not set[\s\S]*?Unnamed object \[Unknown type\]\[Not set\]/);
  vm.runInContext('state.config.deviceConnections.sensor = ""; state.config.deviceProfiles.sensor.bacnet.objects = {}', context);
  const empty = vm.runInContext('profileOverviewHtml("sensor")', context);
  assert.match(empty, /BACnet controller is not configured/);
  assert.match(empty, /No payload mappings configured/);
});

test("clicking Next commits a focused profile name before switching tabs", async () => {
  const { context, container, handlers, document } = createEditorContext();
  const buttons = ["lorawan", "mapping", "bacnet", "overview"].map((key) => ({
    dataset: { deviceTab: key }, setAttribute() {}, focus() {}
  }));
  const panels = buttons.map((button) => ({ dataset: { deviceTabPanel: button.dataset.deviceTab } }));
  container.querySelectorAll = (selector) => selector === "[data-device-tab]" ? buttons : panels;
  container.querySelector = () => ({ hidden: false });
  vm.runInContext(`
    state.config = { connections: {}, deviceConnections: { sensor: "" }, deviceProfiles: {
      sensor: { controller: {}, bacnet: { objects: {} } }
    } };
    state.selectedDevice = "sensor";
    state.deviceProfileTabs.sensor = "lorawan";
  `, context);
  document.activeElement = {
    matches: (selector) => selector === '#device-config-panel [data-path="_name"]',
    blur() {
      document.activeElement = null;
      vm.runInContext('renameDevice("sensor", "renamed")', context);
    }
  };
  let prevented = false;
  handlers.mousedown({
    target: { closest: (selector) => selector === "[data-device-tab], [data-device-tab-next]" },
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, true);
  await handlers.click({ target: { closest: (selector) => selector === "[data-device-tab-next]" } });
  assert.equal(vm.runInContext("state.selectedDevice", context), "renamed");
  assert.equal(vm.runInContext("state.deviceProfileTabs.renamed", context), "mapping");
  assert.equal(panels[1].hidden, false);
});

test("LoRaWAN class and flush queue radios retain their values and boolean type", () => {
  const { context, container, handlers } = createEditorContext();
  vm.runInContext(`
    state.config = { connections: {}, deviceConnections: {}, deviceProfiles: {
      sensor: {
        identity: { maxDevNum: 10 }, controller: { debug: [] }, lorawan: { class: "B", networkServer: "tts", flushDownlinkQueue: false },
        bacnet: { objects: {}, offsetAV: 0, offsetBV: 0, instanceRangeAV: 10, instanceRangeBV: 0 }
      }
    } };
    state.selectedDevice = "sensor";
    renderDevice();
  `, context);
  const radios = (path) => [...container.innerHTML.matchAll(new RegExp(`<input type="radio" name="${path}" data-path="${path}" value="([^"]+)"( checked)?>`, "g"))];
  assert.deepEqual(radios("lorawan.class").map((match) => [match[1], Boolean(match[2])]), [["A", false], ["B", true], ["C", false]]);
  assert.deepEqual(radios("lorawan.flushDownlinkQueue").map((match) => [match[1], Boolean(match[2])]), [["false", true], ["true", false]]);
  const change = (path, value) => handlers.change({ target: {
    type: "radio", value, dataset: { path }, closest: () => null,
    matches: (selector) => selector === "#device-editor [data-path]"
  } });
  change("lorawan.class", "C");
  change("lorawan.flushDownlinkQueue", "true");
  assert.equal(vm.runInContext("state.config.deviceProfiles.sensor.lorawan.class", context), "C");
  assert.equal(vm.runInContext("state.config.deviceProfiles.sensor.lorawan.flushDownlinkQueue", context), true);
  vm.runInContext("renderDevice()", context);
  assert.deepEqual(radios("lorawan.flushDownlinkQueue").map((match) => [match[1], Boolean(match[2])]), [["false", false], ["true", true]]);
  change("lorawan.flushDownlinkQueue", "false");
  assert.equal(vm.runInContext("state.config.deviceProfiles.sensor.lorawan.flushDownlinkQueue", context), false);
  vm.runInContext('state.config.deviceProfiles.sensor.lorawan.flushDownlinkQueue = "false"; renderDevice()', context);
  assert.deepEqual(radios("lorawan.flushDownlinkQueue").map((match) => [match[1], Boolean(match[2])]), [["false", true], ["true", false]]);
});
