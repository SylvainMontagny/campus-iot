const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createNavigation() {
  const elements = {};
  const handlers = {};
  const document = {
    addEventListener(type, handler) { handlers[type] = handler; },
    querySelector(selector) {
      if (selector === "#zone-navigation") return null;
      elements[selector] ||= {
        innerHTML: "",
        classList: { toggle() {} },
        setAttribute() {},
        addEventListener() {},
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
    state.config.zonesSchedules.zones = [
      { scheduleName: "room-a", devices: {} },
      { scheduleName: "schedule-b", configuration: EVENTS_CONF, devices: {} },
      { scheduleName: "room-c", configuration: ICAL_CONF, excluded: true, devices: {} }
    ];
    state.selectedView = "zone";
    state.selectedZone = 1;
    render = () => renderNavigation();
    renderNavigation();
  `, context);
  return { context, elements, handlers };
}

test("zones sidebar contains only the section button and navigation renders without a zone list", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /<button class="rail-title rail-title-zones"[^>]*>Zones &amp; Schedules<\/button>\s*<\/div>/);
  assert.doesNotMatch(html, /id="zone-navigation"/);
  const nav = createNavigation();
  assert.doesNotThrow(() => vm.runInContext("renderNavigation()", nav.context));
});

test("schedule tabs show their own zones and retain selection across renders", async () => {
  const nav = createNavigation();
  vm.runInContext("renderScheduleGlobal()", nav.context);
  let html = nav.elements["#schedule-global-editor"].innerHTML;
  assert.match(html, /data-schedule-tab-panel="icalToScheduleConf">/);
  assert.match(html, /data-schedule-tab-panel="scheduleEventsConf" hidden>/);
  const [ical, events] = html.split(/<div role="tabpanel"/).slice(1);
  assert.match(ical, /Zones \(2\)/);
  assert.match(ical, /data-select-zone="0"[\s\S]*room-a/);
  assert.match(ical, /data-select-zone="2"[\s\S]*room-c/);
  assert.doesNotMatch(ical, /schedule-b/);
  assert.match(events, /Zones \(1\)/);
  assert.match(events, /data-select-zone="1"[\s\S]*schedule-b/);
  assert.doesNotMatch(events, /room-a|room-c/);

  const button = { dataset: { scheduleTab: "scheduleEventsConf" } };
  await nav.handlers.click({ target: { closest: (selector) => selector === "[data-schedule-tab]" ? button : null } });
  assert.equal(vm.runInContext("state.selectedScheduleTab", nav.context), "scheduleEventsConf");
  assert.equal(nav.elements['[data-schedule-tab="scheduleEventsConf"]'].focused, true);
  vm.runInContext("renderScheduleGlobal()", nav.context);
  html = nav.elements["#schedule-global-editor"].innerHTML;
  assert.match(html, /data-schedule-tab-panel="icalToScheduleConf" hidden>/);
  assert.match(html, /data-schedule-tab-panel="scheduleEventsConf">/);

  const zone = { dataset: { selectZone: "1" } };
  await nav.handlers.click({ target: { closest: (selector) => selector === "[data-select-zone]" ? zone : null } });
  assert.equal(vm.runInContext("state.selectedView", nav.context), "zone");
  assert.equal(vm.runInContext("state.selectedZone", nav.context), 1);
  assert.equal(vm.runInContext("state.selectedScheduleTab", nav.context), "scheduleEventsConf");
});

test("iCal zone cards list assigned devices and tabs do not repeat their titles as headings", () => {
  const nav = createNavigation();
  vm.runInContext(`
    state.config.zonesSchedules.zones[0].devices = {
      "sensor<&": { deviceNums: [0, 5] },
      "valve": { deviceNums: [] }
    };
    state.config.zonesSchedules.zones[1].devices = { hiddenProfile: { deviceNums: [8] } };
    renderScheduleGlobal();
  `, nav.context);
  const html = nav.elements["#schedule-global-editor"].innerHTML;
  assert.match(html, /data-schedule-tab="icalToScheduleConf">Control a zone from ical calendar<\/button>/);
  assert.doesNotMatch(html, /<h2>(?:Control a zone from ical calendar|Add events to an existing BACnet schedule object)<\/h2>/);
  const [ical, events] = html.split(/<div role="tabpanel"/).slice(1);
  assert.match(ical, /Devices: <strong>sensor&lt;&amp;<\/strong> \(0, 5\)/);
  assert.match(ical, /Devices: <strong>valve<\/strong> \(none\)/);
  assert.match(ical, /data-select-zone="2"[\s\S]*?Devices: none/);
  assert.doesNotMatch(events, /Devices:|hiddenProfile/);
});

test("schedule tabs support keyboard navigation and empty zone lists", () => {
  const nav = createNavigation();
  vm.runInContext("state.config.zonesSchedules.zones = []; renderScheduleGlobal()", nav.context);
  let html = nav.elements["#schedule-global-editor"].innerHTML;
  assert.equal((html.match(/No zones yet\./g) || []).length, 2);
  let prevented = false;
  const tab = { dataset: { scheduleTab: "icalToScheduleConf" } };
  nav.handlers.keydown({
    key: "ArrowRight",
    target: { closest: (selector) => selector === '[role="tab"][data-schedule-tab]' ? tab : null },
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(vm.runInContext("state.selectedScheduleTab", nav.context), "scheduleEventsConf");
  html = nav.elements["#schedule-global-editor"].innerHTML;
  assert.match(html, /data-schedule-tab-panel="scheduleEventsConf">/);
});

test("zone cards show the default configuration indicator only for inherited settings", () => {
  const nav = createNavigation();
  vm.runInContext('state.config.zonesSchedules.zones[1].valueOccupied = 21; renderNavigation(); renderScheduleGlobal();', nav.context);
  const html = nav.elements["#schedule-global-editor"].innerHTML;
  assert.match(html, /data-select-zone="0"[\s\S]*?room-a <small class="zone-default-tag">Default config<\/small>/);
  assert.match(html, /data-select-zone="1"[\s\S]*?<strong>schedule-b<\/strong>/);
  assert.match(html, /data-select-zone="2"[\s\S]*?room-c <small class="zone-default-tag">Default config<\/small>/);
});

test("adding a zone from a schedule tab uses that tab's configuration", async () => {
  for (const key of ["icalToScheduleConf", "scheduleEventsConf"]) {
    const nav = createNavigation();
    vm.runInContext("renderScheduleGlobal()", nav.context);
    const html = nav.elements["#schedule-global-editor"].innerHTML;
    const label = key === "icalToScheduleConf" ? "Control a new zone" : "Add new events";
    assert.match(html, new RegExp(`data-action="add-zone" data-zone-configuration="${key}"[^>]*>[^<]*<span[^>]*>\\+<\\/span> ${label}`));
    const add = { dataset: { action: "add-zone", zoneConfiguration: key }, classList: { contains: () => false } };
    await nav.handlers.click({ target: { closest: (selector) => selector === "[data-action]" ? add : null } });
    assert.equal(vm.runInContext("state.config.zonesSchedules.zones[3].configuration", nav.context), key);
    assert.equal(vm.runInContext("state.selectedScheduleTab", nav.context), key);
    assert.equal(vm.runInContext("state.selectedView", nav.context), "zone");
    if (key === "scheduleEventsConf") {
      assert.equal(vm.runInContext("state.config.zonesSchedules.zones[3].scheduleID", nav.context), "");
    }
  }
});
