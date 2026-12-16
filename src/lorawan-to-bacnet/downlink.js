// Protocol-independent downlink preparation: decides if a downlink is needed and builds the MQTT message.

// MQTT logging: formats the selected BMS protocol and connection name for device messages.
function protocolLabel(device) {
  const labels = { restAPIBacnet: "Rest API", bacnet: "BACnet" };
  const protocol = labels[device.controller.protocol] ?? device.controller.protocol;
  const connectionName = device.controller.connectionName;
  return connectionName ? `${connectionName} - ${protocol}` : protocol;
}

// Range is an offset band [center + min, center + max].
// Downlink decision: checks whether a value falls inside a configured offset band.
function isWithinBand(range, center, value) {
  const [min, max] = Array.isArray(range) && range.length >= 2 ? range : [0, 0];
  return value >= center + min && value <= center + max;
}

// Downlink decision: compares a mapped value with its last sent value or a related uplink value.
function shouldTriggerDownlink(objects, previousObjects, objectName, object) {
  const previousValue = previousObjects[objectName]?.value;
  const uplinkValue = object.uplinkToCompareWith ? objects[object.uplinkToCompareWith]?.value : undefined;

  switch (object.downlinkStrategy) {
    case "onChangeOfThisValue":
      return object.value !== previousValue;
    case "onChangeOfThisValueWithinRange":
      // Send when the previously sent value is outside the band around the BMS value.
      return !isWithinBand(object.range, object.value, previousValue);
    case "compareToUplinkObjectWithinRange":
      return uplinkValue !== undefined && !isWithinBand(object.range, uplinkValue, object.value);
    case "compareToUplinkObject":
      return uplinkValue !== undefined && object.value !== uplinkValue;
    default:
      return false;
  }
}

// Downlink encoding: groups all downlink values that share the selected LoRaWAN port.
function buildPayloadForObject(objects, objectName) {
  const downlinkPort = objects[objectName].downlinkPort;
  const payload = {};
  for (const [candidateName, candidate] of Object.entries(objects)) {
    if (candidate.dataDirection === "downlink" && candidate.downlinkPort === downlinkPort) {
      payload[candidateName] = candidate.value;
    }
  }
  return { downlinkPort, payload };
}

// Downlink logging: explains which mapped value and strategy caused a downlink.
function describeTrigger(device, objects, previousObjects, objectName) {
  const object = objects[objectName];
  const sourceName = object.uplinkToCompareWith;
  const sourceValue = sourceName ? objects[sourceName]?.value : undefined;
  const base = `${device.identity.deviceName} (${protocolLabel(device)}): Downlink scheduled: `;

  switch (object.downlinkStrategy) {
    case "onChangeOfThisValue":
      return `${base}${objectName} ${object.value} ≠ previous value ${previousObjects[objectName]?.value}`;
    case "onChangeOfThisValueWithinRange":
      return `${base}${objectName} ${object.value} (range ${object.range?.[0]} / ${object.range?.[1]}) and previous value ${previousObjects[objectName]?.value} is outside the range`;
    case "compareToUplinkObjectWithinRange":
      return `${base}${sourceName} ${sourceValue} (range ${object.range?.[0]} / ${object.range?.[1]}) and ${objectName} ${object.value} is outside the range`;
    case "compareToUplinkObject":
      return `${base}${sourceName} ${sourceValue} ≠ ${objectName} ${object.value}`;
    default:
      return `${base}${objectName} ${object.value}`;
  }
}

// Network-server adapter: encodes mapped downlink values into the configured server's MQTT message format.
function buildMessage(device, downlinkPort, payload, confirmed, log) {
  const objects = device.bacnet.objects;
  const remapped = {};
  for (const [objectName, value] of Object.entries(payload)) {
    remapped[objects[objectName].lorawanPayloadName || objectName] = value;
  }

  const { networkServer: configuredServer, flushDownlinkQueue } = device.lorawan;
  // The Things Stack (TTN) is processed exactly like TTS.
  const networkServer = configuredServer === "ttn" ? "tts" : configuredServer;
  const topic = device.mqtt.topicDownlink;

  if (networkServer === "tts") {
    return {
      topic: topic + (flushDownlinkQueue ? "/replace" : "/push"),
      payload: { downlinks: [{ f_port: downlinkPort, decoded_payload: remapped, priority: "NORMAL", confirmed }] }
    };
  }
  if (networkServer === "chirpstack") {
    if (flushDownlinkQueue === true) {
      log("info", `${device.identity.deviceName}: ChirpStack downlink queue flush (gRPC) is not supported yet`, undefined, "down");
    }
    return {
      topic,
      payload: { devEui: device.identity.devEUI, confirmed, fPort: downlinkPort, object: remapped }
    };
  }
  if (networkServer === "actility") {
    const driver = device.lorawan.actility?.driver || {};
    return {
      topic,
      payload: {
        DevEUI_downlink: {
          DevEUI: device.identity.devEUI,
          FPort: downlinkPort,
          payload: remapped,
          Confirmed: confirmed ? "1" : "0",
          FlushDownlinkQueue: String(+Boolean(flushDownlinkQueue)),
          DriverCfg: { app: { pId: driver.pId, mId: driver.mId, ver: driver.ver } }
        }
      }
    };
  }
  return null;
}

/**
 * Downlink coordinator: prepares an MQTT message when a configured strategy triggers.
 * Updates previousValues[deviceName] with the values that are sent.
 */
function prepareDownlink(device, previousValues, log = () => {}, allowedStrategies) {
  const name = device.identity.deviceName;
  const objects = device.bacnet.objects;
  previousValues[name] ||= structuredClone(device);
  const previousObjects = previousValues[name].bacnet?.objects || {};

  let highPriority = null;
  let lowPriority = null;
  for (const [objectName, object] of Object.entries(objects)) {
    if (object.dataDirection !== "downlink" || (allowedStrategies && !allowedStrategies.has(object.downlinkStrategy))
      || !shouldTriggerDownlink(objects, previousObjects, objectName, object)) continue;
    if (object.downlinkPortPriority === "high") {
      highPriority = objectName;
      break;
    }
    if (object.downlinkPortPriority === "low") lowPriority = objectName;
  }

  const triggerName = highPriority ?? lowPriority;
  if (triggerName === null) {
    if (Object.values(objects).some((object) => object.dataDirection === "downlink")) {
      log("info", `${name} (${protocolLabel(device)}): No downlink`, undefined, "down");
    }
    return null;
  }

  const { downlinkPort, payload } = buildPayloadForObject(objects, triggerName);
  log("info", describeTrigger(device, objects, previousObjects, triggerName), undefined, "down");

  device.lorawan.downlinkPort = downlinkPort;
  for (const [objectName, value] of Object.entries(payload)) {
    if (previousObjects[objectName]) previousObjects[objectName].value = value;
  }

  const confirmed = ["onChangeOfThisValue", "onChangeOfThisValueWithinRange"].includes(objects[triggerName].downlinkStrategy);
  return buildMessage(device, downlinkPort, payload, confirmed, log);
}

module.exports = { prepareDownlink, protocolLabel };
