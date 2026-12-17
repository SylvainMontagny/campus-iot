const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createPreview() {
  const fields = {
    "identity.maxDevNum": { value: "10" },
    "bacnet.offsetAV": { value: "100" },
    "bacnet.instanceRangeAV": { value: "10" },
    "bacnet.offsetBV": { value: "200" },
    "bacnet.instanceRangeBV": { value: "5" }
  };
  const customInputs = [{ value: "3" }];
  const availability = ["AV", "BV"].map((type) => ({ dataset: { instanceAvailability: type }, innerHTML: "" }));
  const cells = ["AV", "BV"].flatMap((type) => [0, 1, 2, "custom"].map((num) => ({
    dataset: { instanceRange: type, instanceNum: String(num) },
    textContent: ""
  })));
  const panel = {
    querySelector(selector) {
      return fields[selector.match(/^\[data-path="([^"]+)"\]$/)?.[1]];
    },
    querySelectorAll(selector) {
      if (selector === "[data-instance-device-num]") return customInputs;
      if (selector === "[data-instance-range]") return cells;
      if (selector === "[data-instance-availability]") return availability;
      throw new Error(`Unexpected selector: ${selector}`);
    }
  };
  const listeners = {};
  const document = {
    querySelector(selector) {
      if (selector === "#device-config-panel") return panel;
      if (selector === "#import-file") return { addEventListener() {} };
      throw new Error(`Unexpected selector: ${selector}`);
    },
    addEventListener(type, handler) { listeners[type] = handler; }
  };
  const context = vm.createContext({ document });
  const source = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.lastIndexOf("\ninitializeAuthentication();")), context);
  vm.runInContext('state.selectedDevice = "loraDeviceA"', context);
  const input = (target, isCustom) => listeners.input({
    target: { ...target, matches: (selector) => isCustom ? selector.includes("[data-instance-device-num]") : selector.includes(`[data-path="${target.path}"]`) }
  });
  const changeManualInstance = (name, value) => listeners.change({
    target: {
      value, type: "number", dataset: { path: "instanceNum" },
      matches: (selector) => selector === "#device-editor [data-path]",
      closest: () => ({ dataset: { objectCard: name } })
    }
  });
  const text = (type, num) => cells.find((cell) => cell.dataset.instanceRange === type && cell.dataset.instanceNum === String(num)).textContent;
  return { context, fields, customInputs, availability, input, changeManualInstance, text };
}

test("preview renders one table with device names and AV and BV ranges", () => {
  const preview = createPreview();
  const html = vm.runInContext('instanceRangeTablesHtml("loraDeviceA")', preview.context);
  assert.match(html, /Instance range recap &amp; Test zone/);
  assert.equal((html.match(/<table/g) || []).length, 1);
  assert.match(html, /<th scope="col">LoRaWAN device name<\/th><th scope="col">AV instance range<\/th><th scope="col">BV instance range<\/th>/);
  assert.equal((html.match(/<tr><td>/g) || []).length, 4);
  for (const num of [0, 1, 2, "custom"]) {
    const name = num === "custom" ? 'loraDeviceA-<input' : `loraDeviceA-${num}`;
    assert.ok(html.includes(`${name}`));
    assert.match(html, new RegExp(`<td data-instance-range="AV" data-instance-num="${num}"></td><td data-instance-range="BV" data-instance-num="${num}"></td>`));
  }
  assert.equal((html.match(/data-instance-device-num/g) || []).length, 1);
  vm.runInContext("updateInstanceRangeTables()", preview.context);
  assert.equal(preview.text("AV", 0), "100 to 109");
  assert.equal(preview.text("BV", 0), "200 to 204");
  assert.equal(preview.text("AV", 1), "110 to 119");
  assert.equal(preview.text("AV", 2), "120 to 129");
  assert.equal(preview.text("AV", "custom"), "130 to 139");
  assert.equal(preview.text("BV", "custom"), "215 to 219");
  preview.fields["bacnet.offsetAV"].value = "0";
  preview.input({ path: "bacnet.offsetAV", value: "0" }, false);
  assert.deepEqual([0, 1, 2].map((num) => preview.text("AV", num)), ["0 to 9", "10 to 19", "20 to 29"]);
});

test("each profile field updates the preview on input, including zero and invalid values", () => {
  const preview = createPreview();
  const change = (path, value) => {
    preview.fields[path].value = value;
    preview.input({ path, value }, false);
  };
  change("bacnet.offsetAV", "50");
  assert.equal(preview.text("AV", 1), "60 to 69");
  change("bacnet.instanceRangeAV", "4");
  assert.equal(preview.text("AV", 2), "58 to 61");
  change("bacnet.offsetBV", "30");
  assert.equal(preview.text("BV", 1), "35 to 39");
  change("bacnet.instanceRangeBV", "0");
  assert.equal(preview.text("BV", 1), "No object available");
  assert.equal(preview.text("BV", "custom"), "No object available");
  change("bacnet.instanceRangeAV", "0");
  assert.equal(preview.text("AV", 2), "No object available");
  change("bacnet.instanceRangeAV", "");
  assert.equal(preview.text("AV", 1), "Enter a valid offset and object count");
});

test("custom number updates both range columns immediately, allows zero and rejects invalid values", () => {
  const preview = createPreview();
  preview.input({ value: "7" }, true);
  assert.equal(preview.text("AV", "custom"), "170 to 179");
  assert.equal(preview.text("BV", "custom"), "235 to 239");
  assert.equal(preview.customInputs[0].value, "7");
  preview.input({ value: "0" }, true);
  assert.equal(preview.text("AV", "custom"), "100 to 109");
  assert.equal(preview.text("BV", "custom"), "200 to 204");
  for (const value of ["", "-1", "1.5"]) {
    preview.input({ value }, true);
    assert.equal(preview.text("AV", "custom"), "Enter a non-negative whole device number");
  }
});

test("custom number is checked against the maximum as either input changes", () => {
  const preview = createPreview();
  preview.input({ value: "9" }, true);
  assert.equal(preview.text("AV", "custom"), "190 to 199");
  assert.equal(preview.text("BV", "custom"), "245 to 249");
  preview.input({ value: "10" }, true);
  assert.equal(preview.text("AV", "custom"), "device Number too high");
  assert.equal(preview.text("BV", "custom"), "device Number too high");
  preview.fields["bacnet.instanceRangeBV"].value = "0";
  preview.input({ path: "bacnet.instanceRangeBV", value: "0" }, false);
  assert.equal(preview.text("BV", "custom"), "device Number too high");
  preview.fields["identity.maxDevNum"].value = "11";
  preview.input({ path: "identity.maxDevNum", value: "11" }, false);
  assert.equal(preview.text("AV", "custom"), "200 to 209");
  assert.equal(preview.text("BV", "custom"), "No object available");
  preview.fields["identity.maxDevNum"].value = "0";
  preview.input({ path: "identity.maxDevNum", value: "0" }, false);
  assert.equal(preview.text("AV", "custom"), "device Number too high");
  preview.input({ value: "0" }, true);
  assert.equal(preview.text("AV", "custom"), "device Number too high");
  assert.equal(preview.text("AV", 0), "device Number too high");
  preview.fields["identity.maxDevNum"].value = "";
  preview.input({ path: "identity.maxDevNum", value: "" }, false);
  assert.equal(preview.text("AV", "custom"), "Enter a valid maximum number of devices");
  assert.equal(preview.text("BV", "custom"), "Enter a valid maximum number of devices");
});

test("availability tables show all profiles, gaps, manual instances and overlapping reservations", () => {
  const { context } = createPreview();
  vm.runInContext(`
    state.selectedDevice = "current";
    const profile = (offsetAV, instanceRangeAV, offsetBV, instanceRangeBV, maxDevNum, objects = {}) => ({
      identity: { maxDevNum }, bacnet: { offsetAV, instanceRangeAV, offsetBV, instanceRangeBV, objects }
    });
    state.config = { deviceProfiles: {
      current: profile(40, 5, 10, 2, 2),
      "sensor<&": profile(10, 5, 0, 2, 2, {
        manual: { objectType: "analogValue", assignementMode: "manual", instanceNum: 30 }
      }),
      overlap: profile(15, 10, 4194301, 2, 1),
      empty: profile(100, 0, 200, 1, 0)
    } };
  `, context);
  const av = vm.runInContext('instanceAvailabilityHtml("AV")', context);
  const row = (start, end, name, css) => `<tr class="instance-${css}"><td>${start} to ${end}</td><td>${name}</td></tr>`;
  assert.match(av, /<th scope="col">AV instance number<\/th><th scope="col">Which device profile occupies the slot\?<\/th>/);
  assert.ok(av.includes([
    row(0, 9, "Available", "available"),
    row(10, 19, "sensor&lt;&amp;", "reserved"),
    row(15, 24, "overlap", "reserved"),
    row(25, 29, "Available", "available"),
    row(30, 30, "sensor&lt;&amp;", "reserved"),
    row(31, 39, "Available", "available"),
    row(40, 49, "current", "current"),
    row(50, 4194302, "Available", "available")
  ].join("")));
  const bv = vm.runInContext('instanceAvailabilityHtml("BV")', context);
  assert.match(bv, /<th scope="col">BV instance number<\/th><th scope="col">Which device profile occupies the slot\?<\/th>/);
  assert.ok(bv.includes([
    row(0, 3, "sensor&lt;&amp;", "reserved"),
    row(4, 9, "Available", "available"),
    row(10, 13, "current", "current"),
    row(14, 4194300, "Available", "available"),
    row(4194301, 4194302, "overlap", "reserved")
  ].join("")));
  assert.doesNotMatch(bv, /<td>empty<\/td>/);
  vm.runInContext('state.selectedDevice = "sensor<&"', context);
  const switched = vm.runInContext('instanceAvailabilityHtml("AV")', context);
  assert.ok(switched.includes(row(10, 19, "sensor&lt;&amp;", "current")));
  assert.ok(switched.includes(row(30, 30, "sensor&lt;&amp;", "current")));
  assert.ok(switched.includes(row(40, 49, "current", "reserved")));
});

test("availability covers an empty or fully reserved space and reports invalid profiles", () => {
  const { context } = createPreview();
  vm.runInContext('state.config = { deviceProfiles: {} }', context);
  assert.match(vm.runInContext('instanceAvailabilityHtml("AV")', context),
    /instance-available"><td>0 to 4194302<\/td><td>Available<\/td>/);
  vm.runInContext(`
    state.config.deviceProfiles.full = {
      identity: { maxDevNum: 1 },
      bacnet: { offsetAV: 0, instanceRangeAV: 4194303, objects: {} }
    };
  `, context);
  const full = vm.runInContext('instanceAvailabilityHtml("AV")', context);
  assert.match(full, /instance-reserved"><td>0 to 4194302<\/td><td>full<\/td>/);
  assert.doesNotMatch(full, /instance-available/);
  vm.runInContext("state.config.deviceProfiles.full.bacnet.offsetAV = -1", context);
  const invalid = vm.runInContext('instanceAvailabilityHtml("AV")', context);
  assert.match(invalid, /Availability cannot be determined: invalid AV allocation in full/);
  assert.doesNotMatch(invalid, /Available<\/td>/);
});

test("availability tables update the current allocation as fields are edited", () => {
  const preview = createPreview();
  vm.runInContext(`
    state.config = { deviceProfiles: {
      loraDeviceA: {
        identity: { maxDevNum: 10 },
        bacnet: { offsetAV: 100, instanceRangeAV: 10, offsetBV: 200, instanceRangeBV: 5, objects: {} }
      }
    } };
  `, preview.context);
  const html = (type) => preview.availability.find((element) => element.dataset.instanceAvailability === type).innerHTML;
  const change = (path, value) => {
    preview.fields[path].value = value;
    preview.input({ path, value }, false);
  };
  change("bacnet.offsetAV", "10");
  assert.match(html("AV"), /instance-current"><td>10 to 109<\/td><td>loraDeviceA<\/td>/);
  change("identity.maxDevNum", "2");
  assert.match(html("AV"), /instance-current"><td>10 to 29<\/td><td>loraDeviceA<\/td>/);
  assert.match(html("BV"), /instance-current"><td>200 to 209<\/td><td>loraDeviceA<\/td>/);
  change("bacnet.instanceRangeBV", "0");
  assert.doesNotMatch(html("BV"), /instance-reserved/);
  change("bacnet.offsetAV", "");
  assert.match(html("AV"), /Availability cannot be determined/);
  assert.doesNotMatch(html("BV"), /Availability cannot be determined/);
});

test("editing a manual instance refreshes the current profile reservation", () => {
  const preview = createPreview();
  vm.runInContext(`
    state.config = { deviceProfiles: {
      loraDeviceA: {
        identity: { maxDevNum: 10 },
        bacnet: { offsetAV: 100, instanceRangeAV: 10, offsetBV: 200, instanceRangeBV: 5, objects: {
          manual: { objectType: "analogValue", assignementMode: "manual", instanceNum: 2 }
        } }
      }
    } };
  `, preview.context);
  preview.changeManualInstance("manual", "4");
  assert.match(preview.availability[0].innerHTML, /instance-current"><td>4 to 4<\/td><td>loraDeviceA<\/td>/);
  assert.doesNotMatch(preview.availability[0].innerHTML, /instance-current"><td>2 to 2<\/td>/);
});

test("new profiles start at the first free AV and BV instance, including manual reservations", () => {
  const { context } = createPreview();
  vm.runInContext(`
    state.config = { connections: {}, deviceConnections: {}, deviceProfiles: {
      first: {
        identity: { maxDevNum: 2 },
        bacnet: { offsetAV: 0, instanceRangeAV: 5, offsetBV: 0, instanceRangeBV: 2, objects: {
          manualAV: { objectType: "analogValue", assignementMode: "manual", instanceNum: 10 },
          manualBV: { objectType: "binaryValue", assignementMode: "manual", instanceNum: 4 }
        } }
      },
      second: {
        identity: { maxDevNum: 1 },
        bacnet: { offsetAV: 20, instanceRangeAV: 3, offsetBV: 8, instanceRangeBV: 3, objects: {} }
      }
    } };
  `, context);
  assert.equal(vm.runInContext('makeDevice("new", "").bacnet.offsetAV', context), 11);
  assert.equal(vm.runInContext('makeDevice("new", "").bacnet.offsetBV', context), 5);
  vm.runInContext('state.config.deviceProfiles = {}', context);
  assert.equal(vm.runInContext('makeDevice("empty", "").bacnet.offsetAV', context), 0);
  assert.equal(vm.runInContext('makeDevice("empty", "").bacnet.offsetBV', context), 0);
});

test("new profiles leave offsets empty if space is exhausted or allocations are invalid", () => {
  const { context } = createPreview();
  vm.runInContext(`
    state.config = { connections: {}, deviceConnections: {}, deviceProfiles: {
      full: { identity: { maxDevNum: 1 }, bacnet: {
        offsetAV: 0, instanceRangeAV: 4194303, offsetBV: -1, instanceRangeBV: 1, objects: {}
      } }
    } };
  `, context);
  assert.equal(vm.runInContext('makeDevice("new", "").bacnet.offsetAV', context), "");
  assert.equal(vm.runInContext('makeDevice("new", "").bacnet.offsetBV', context), "");
});
