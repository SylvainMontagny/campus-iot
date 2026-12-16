const mqtt = require("mqtt");
const net = require("node:net");
const { isDeepStrictEqual } = require("node:util");
const { processRestApiBacnet, readPollingDownlinks: readRestPollingDownlinks } = require("../bms-connections/adapters/distech-api/device-communication");
const { processBacnet, readPollingDownlinks: readBacnetPollingDownlinks } = require("../bms-connections/adapters/bacnet/device-communication");
const { prepareDownlink, protocolLabel } = require("../lorawan-to-bacnet/downlink");
const { createLogService } = require("../logs/service");
const { extractPayloadCatalogEntry, mapIncomingPacket } = require("../lorawan-to-bacnet/payload-mapping");

const RECONNECT_PERIOD_MS = 20000;
const SECURE_MQTT_PORTS = [8883, 8884];
// Our own downlink publications come back when subscribed to a wildcard topic.
const DOWNLINK_TOPIC = /(\/down\/(push|replace)|\/command\/down|\/downlink)$/;
const CLASS_C_STRATEGIES = new Set(["onChangeOfThisValue", "onChangeOfThisValueWithinRange"]);
const CLASS_C_INTERVAL_MS = 10000;
// MQTT service: manages broker connection, device processing, logs, and protocol-specific downlink dispatch.
function createMqttService({ getDeviceProfiles, getScheduleValues, onPayloadCatalogUpdate, onLog = () => {}, clientFactory = mqtt.connect, restApiBacnetHandler = processRestApiBacnet, bacnetHandler = processBacnet, readRestDownlinks = readRestPollingDownlinks, readBacnetDownlinks = readBacnetPollingDownlinks } = {}) {
  const protocolHandlers = { restAPIBacnet: restApiBacnetHandler, bacnet: bacnetHandler };
  const pollingReaders = { restAPIBacnet: readRestDownlinks, bacnet: readBacnetDownlinks };
  const previousValues = {};
  const deviceLocks = new Map();
  const profileVersions = new Map();
  let classCTimer = null;
  let polling = false;
  let client = null;
  let state = "disconnected";
  let settings = null;
  const logService = createLogService({ onLog });
  const { addRawMessage, getRawMessages, addLog, getLogs } = logService;

  // MQTT downlink processing: prepares and publishes a network-server message after BMS processing succeeds.
  async function sendDownlink(device, deviceLog, allowedStrategies) {
    const name = device.identity.deviceName;
    previousValues[name] ||= structuredClone(device);
    const previous = previousValues[name];
    const draft = { [name]: structuredClone(previous) };
    const message = prepareDownlink(device, draft, deviceLog, allowedStrategies);
    if (message) {
      try {
        await publish(message.topic, message.payload);
      } catch (error) {
        addLog("error", `${name}: Downlink publication failed: ${error.message}`);
        return;
      }
      if (previousValues[name] === previous) previousValues[name] = draft[name];
    }
    deviceLog("info", `${name} (${protocolLabel(device)}): TX time = ${Date.now() - device.transmitTime}ms`, undefined, "txTime");
  }

  function withDeviceLocks(names, operation) {
    const uniqueNames = [...new Set(names)];
    const pending = uniqueNames.map((name) => deviceLocks.get(name)).filter(Boolean);
    let release;
    const lock = new Promise((resolve) => { release = resolve; });
    for (const name of uniqueNames) deviceLocks.set(name, lock);
    return Promise.all(pending).then(operation).finally(() => {
      for (const name of uniqueNames) {
        if (deviceLocks.get(name) === lock) deviceLocks.delete(name);
      }
      release();
    });
  }

  function deviceLogger(device) {
    const debug = device.controller?.debug || [];
    return (level, message, details, category) => {
      if (level === "error" || debug.includes(category) || (level !== "output" && debug.includes("all"))) addLog(level, message, details);
    };
  }

  function updateClassCPolling(profiles) {
    const enabled = Object.values(profiles).some((profile) => profile.lorawan?.class === "C");
    if (enabled && !classCTimer) {
      classCTimer = setInterval(() => {
        pollClassC().catch((error) => addLog("error", `Class C polling failed: ${error.message || String(error)}`));
      }, CLASS_C_INTERVAL_MS);
      classCTimer.unref();
    } else if (!enabled && classCTimer) {
      clearInterval(classCTimer);
      classCTimer = null;
    }
  }

  async function pollClassC() {
    if (polling) return;
    polling = true;
    try {
      const profiles = await getDeviceProfiles();
      const groups = new Map();
      for (const [name, previous] of Object.entries(previousValues)) {
        const profile = profiles[previous.identity?.deviceProfile];
        if (profile?.lorawan?.class !== "C") continue;
        const objects = previous.bacnet?.objects || {};
        const ports = new Set(Object.values(objects)
          .filter((object) => object.dataDirection === "downlink" && CLASS_C_STRATEGIES.has(object.downlinkStrategy))
          .map((object) => object.downlinkPort));
        if (!ports.size) continue;
        const controller = previous.controller;
        const key = JSON.stringify([controller.connectionName, controller.protocol, controller.ipAddress, controller.model]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ name, ports });
      }

      await Promise.all([...groups.values()].map((members) => withDeviceLocks(members.map(({ name }) => name), async () => {
        const devices = [];
        const references = new Map();
        for (const { name, ports } of members) {
          const previous = previousValues[name];
          if (!previous || profiles[previous.identity.deviceProfile]?.lorawan?.class !== "C") continue;
          const device = structuredClone(previous);
          device.controller.debug = profiles[previous.identity.deviceProfile].controller?.debug || [];
          device.transmitTime = Date.now();
          devices.push({ device, previous });
          for (const object of Object.values(device.bacnet.objects)) {
            if (object.dataDirection !== "downlink" || !ports.has(object.downlinkPort)) continue;
            const key = `${object.objectType}:${object.instanceNum}`;
            if (!references.has(key)) references.set(key, []);
            references.get(key).push(object);
          }
        }
        if (!devices.length || !references.size) return;
        const representative = devices[0].device;
        const reader = pollingReaders[representative.controller.protocol];
        if (!reader) {
          addLog("error", `Class C polling: Unsupported BMS protocol ${representative.controller.protocol}`);
          return;
        }
        const batch = {
          identity: { deviceName: `Class C polling (${representative.controller.connectionName || representative.controller.ipAddress})` },
          controller: representative.controller,
          bacnet: { objects: Object.fromEntries([...references].map(([key, objects]) => [key, objects[0]])) }
        };
        if (!(await reader(batch, { log: deviceLogger(representative) }))) return;
        for (const objects of references.values()) {
          for (const object of objects.slice(1)) object.value = objects[0].value;
        }
        for (const { device, previous } of devices) {
          if (previousValues[device.identity.deviceName] !== previous) continue;
          await sendDownlink(device, deviceLogger(device), CLASS_C_STRATEGIES);
        }
      }).catch((error) => addLog("error", `Class C polling failed: ${error.message || String(error)}`))));
    } finally {
      polling = false;
    }
  }

  // MQTT status API: returns the broker state and non-secret connection details for the UI.
  function getStatus() {
    return {
      state,
      server: settings?.server || "",
      port: settings?.port || "",
      topic: settings?.topic || ""
    };
  }

  // MQTT downlink processing: publishes a JSON payload only while the broker is connected.
  function publish(topic, payload) {
    return new Promise((resolve, reject) => {
      if (!client || state !== "connected") {
        reject(new Error("MQTT client is not connected"));
        return;
      }
      client.publish(topic, JSON.stringify(payload), (error) => (error ? reject(error) : resolve()));
    });
  }

  // MQTT connection management: closes the active broker client and clears its connection state.
  function disconnect() {
    const activeClient = client;
    client = null;
    state = "disconnected";
    settings = null;
    if (activeClient) activeClient.end(true);
    addLog("info", "Disconnected from MQTT broker.");
    return getStatus();
  }

  // MQTT connection management: validates settings, subscribes to uplinks, and dispatches device messages.
  function connect(options) {
    const server = String(options?.server || "").trim();
    const port = Number(options?.port);
    const topic = String(options?.topic || "").trim();
    if (!server || !Number.isInteger(port) || port < 1 || port > 65535 || !topic) {
      throw new Error("Server, a valid port, and topic are required.");
    }

    if (client) disconnect();
    settings = { server, port, topic };
    // Brokers listening on the standard MQTT-over-TLS ports require an encrypted connection.
    const secure = SECURE_MQTT_PORTS.includes(port);
    state = "connecting";
    addLog("info", `Connecting to MQTT broker ${server}:${port}${secure ? " (TLS)" : ""}.`);

    try {
      const activeClient = clientFactory({
        host: server,
        port,
        protocol: secure ? "mqtts" : "mqtt",
        servername: secure && !net.isIP(server) ? server : undefined,
        username: String(options.username || ""),
        password: String(options.password || ""),
        reconnectPeriod: RECONNECT_PERIOD_MS,
        connectTimeout: 10000
      });
      client = activeClient;

      activeClient.on("connect", () => {
        if (client !== activeClient) return;
        activeClient.subscribe(topic, (error) => {
          if (client !== activeClient) return;
          if (error) {
            state = "error";
            addLog("error", `MQTT topic subscription failed: ${error.message}`);
            return;
          }
          state = "connected";
          addLog("info", `Connected to MQTT broker and subscribed to ${topic}.`);
        });
      });
      activeClient.on("message", async (receivedTopic, payload) => {
        if (client !== activeClient) return;
        addRawMessage(receivedTopic, payload);
        if (DOWNLINK_TOPIC.test(receivedTopic)) return;
        try {
          const catalogEntry = extractPayloadCatalogEntry(payload);
          if (catalogEntry && onPayloadCatalogUpdate) {
            try {
              await onPayloadCatalogUpdate(catalogEntry);
            } catch (error) {
              addLog("error", `Failed to update LoRaWAN payload catalog: ${error.message || String(error)}`);
            }
          }
          const deviceProfiles = await getDeviceProfiles();
          const result = mapIncomingPacket(receivedTopic, payload, deviceProfiles);
          if (result.error) addLog("error", result.error, result.details);
          else if (result.device) {
            const deviceLog = deviceLogger(result.device);
            deviceLog("output", `Device object after MQTT reception:\n${JSON.stringify(result.device, null, 2)}`, result.device, "deviceMqtt");
            const name = result.device.identity.deviceName;
            const profileName = result.device.identity.deviceProfile;
            const profileVersion = profileVersions.get(profileName);
            deviceLog("output", `previousValues of ${name} after MQTT reception:\n${JSON.stringify(previousValues[name] ?? null, null, 2)}`, structuredClone(previousValues[name] ?? null), "previousValuesMqtt");
            await withDeviceLocks([name], async () => {
              if (profileVersions.get(profileName) !== profileVersion) return;
              const protocolHandler = protocolHandlers[result.device.controller?.protocol];
              if (Object.keys(result.device.bacnet.objects).length === 0) {
                addLog("warning", `${name}: Device profile '${result.device.identity.deviceProfile}' has no association between LoRa payload and BACnet object`);
              } else if (protocolHandler) {
                const outcome = await protocolHandler(result.device, { previousValues, log: deviceLog, getInitialValues: getScheduleValues });
                if (outcome?.ok && profileVersions.get(profileName) === profileVersion) await sendDownlink(result.device, deviceLog);
              }
            });
          }
        } catch (error) {
          addLog("error", error.message || String(error));
        }
      });
      activeClient.on("error", (error) => {
        if (client !== activeClient) return;
        state = "error";
        addLog("error", error.message || String(error));
      });
      activeClient.on("close", () => {
        if (client !== activeClient) return;
        // The mqtt client keeps retrying until disconnect() is called.
        state = "connecting";
        addLog("warning", `MQTT connection closed. Reconnecting in ${RECONNECT_PERIOD_MS / 1000}s.`);
      });
    } catch (error) {
      client = null;
      state = "error";
      addLog("error", error.message || String(error));
      throw error;
    }

    return getStatus();
  }

  // MQTT device state: clears cached values when a device profile configuration changes.
  function clearPreviousValues(deviceProfile) {
    profileVersions.set(deviceProfile, (profileVersions.get(deviceProfile) || 0) + 1);
    for (const [deviceName, entry] of Object.entries(previousValues)) {
      if (entry.identity?.deviceProfile === deviceProfile) delete previousValues[deviceName];
    }
  }

  function updateProfileCache(previousProfiles, nextProfiles) {
    const withoutDebug = (profile) => {
      if (!profile?.controller) return profile;
      const { debug, ...controller } = profile.controller;
      return { ...profile, controller };
    };
    for (const name of new Set([...Object.keys(previousProfiles), ...Object.keys(nextProfiles)])) {
      const previous = previousProfiles[name];
      const next = nextProfiles[name];
      if (isDeepStrictEqual(previous, next)) continue;
      if (previous && next && isDeepStrictEqual(withoutDebug(previous), withoutDebug(next))) {
        for (const entry of Object.values(previousValues)) {
          if (entry.identity?.deviceProfile === name) entry.controller.debug = structuredClone(next.controller.debug || []);
        }
      } else {
        clearPreviousValues(name);
      }
    }
  }

  // MQTT device state API: returns copies of cached device values for the selected profile.
  function getPreviousValues(deviceProfile) {
    return Object.values(previousValues)
      .filter((entry) => entry.identity?.deviceProfile === deviceProfile)
      .map((entry) => structuredClone(entry));
  }

  return { connect, disconnect, getStatus, getLogs, getRawMessages, publish, clearPreviousValues, getPreviousValues, updateProfileCache, updateClassCPolling, pollClassC, log: addLog };
}

module.exports = { createMqttService };