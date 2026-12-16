const { default: Bacnet, ApplicationTag, ErrorClass, ErrorCode, ObjectType, PropertyIdentifier, getEnumName, ASN1_ARRAY_ALL: ARRAY_ALL, ASN1_NO_PRIORITY: NO_PRIORITY } = require("@bacnet-js/client");
const { logDeviceObject } = require("../../diagnostics");
const { protocolLabel } = require("../../../lorawan-to-bacnet/downlink");

const DEFAULT_TIMEOUT_MS = 6000;
const BACNET_PORT = 47808;

let sharedClient = null;

/** Native BACnet adapter: writes uplink objects, then reads downlink values into device.bacnet.objects[*].value. */
async function processBacnet(device, { client, previousValues = {}, timeout = DEFAULT_TIMEOUT_MS, log = () => {}, getInitialValues } = {}) {
  if (device?.controller?.protocol !== "bacnet") return { handled: false };

  const bacnetClient = client ?? getClient(timeout);
  const hasDownlink = objectsOf(device, "downlink").length > 0;

  if (objectsOf(device, "uplink").length > 0) {
    if (!(await writeUplinkObjects(bacnetClient, device, previousValues, log, getInitialValues))) return { handled: true, ok: false };
    logDeviceObject(log, device, "uplink");
  }
  if (hasDownlink) {
    if (!(await readDownlinkObjects(bacnetClient, device, previousValues, log, getInitialValues))) return { handled: true, ok: false };
    logDeviceObject(log, device, "downlink");
  }

  return { handled: true, ok: true };
}

// Native BACnet adapter: writes uplink values and creates mapped objects that the BMS does not yet have.
async function writeUplinkObjects(client, device, previousValues, log, getInitialValues) {
  const address = controllerAddress(device);
  const objects = objectsOf(device, "uplink");
  const results = await Promise.allSettled(
    objects.map((object) => client.writeProperty(address, objectId(object), PropertyIdentifier.PRESENT_VALUE, [toAppData(object)], {}))
  );

  const missing = [];
  let ok = true;
  results.forEach((result, index) => {
    if (result.status === "fulfilled") return;
    if (isUnknownObject(result.reason)) {
      missing.push(objects[index]);
      return;
    }
    ok = false;
    log("error", `${device.identity.deviceName} (${protocolLabel(device)}): Error writing BACnet object ${objects[index].objectName}: ${describeError(result.reason)}`);
  });
  if (!ok) return false;
  if (missing.length > 0 && !(await createAndWriteObjects(client, device, missing, previousValues, log, getInitialValues))) return false;

  log("info", `${device.identity.deviceName} (${protocolLabel(device)}): Wrote uplink BACNet objects: ${objects.map((object) => object.objectName).join(", ")}`, undefined, "up");
  return true;
}

// Native BACnet adapter: reads downlink values, creating missing objects once before retrying the read.
async function readDownlinkObjects(client, device, previousValues, log, getInitialValues, created = false, strict = false) {
  const objects = objectsOf(device, "downlink");
  const request = objects.map((object) => ({
    objectId: objectId(object),
    properties: [{ id: PropertyIdentifier.PRESENT_VALUE, index: ARRAY_ALL }]
  }));

  // Native BACnet adapter: retries once after creating missing objects so downlink decisions use their initialized BMS values.
  const createThenRead = async (missingObjects) => {
    if (strict) {
      log("error", `${device.identity.deviceName} (${protocolLabel(device)}): BACnet objects are missing`);
      return false;
    }
    if (created || !(await createAndWriteObjects(client, device, missingObjects, previousValues, log, getInitialValues))) return false;
    return readDownlinkObjects(client, device, previousValues, log, getInitialValues, true);
  };

  let result;
  try {
    result = await client.readPropertyMultiple(controllerAddress(device), request);
  } catch (error) {
    if (isUnknownObject(error)) return createThenRead(objects);
    log("error", `${device.identity.deviceName} (${protocolLabel(device)}): Error reading BACnet objects: ${describeError(error)}`);
    return false;
  }

  let ok = true;
  const missing = [];
  const received = new Set();
  for (const read of result?.values ?? []) {
    const object = objects.find((candidate) => candidate.objectType === read.objectId.type && candidate.instanceNum === read.objectId.instance);
    const first = read.values?.[0]?.value?.[0];
    if (!object || !first) continue;
    received.add(object);
    if (first.type === ApplicationTag.ERROR) {
      if (isUnknownObject(first.value)) {
        missing.push(object);
        continue;
      }
      ok = false;
      log("error", `${device.identity.deviceName} (${protocolLabel(device)}): Error reading BACnet object ${object.objectName}: ${describeBacnetCode(first.value?.errorClass, first.value?.errorCode)}`);
      continue;
    }
    if (strict && (first.value === undefined || first.value === null || !Number.isFinite(Number(first.value)))) {
      ok = false;
      log("error", `${device.identity.deviceName} (${protocolLabel(device)}): Invalid value for BACnet object ${object.objectName}`);
      continue;
    }
    object.value = object.objectType === ObjectType.ANALOG_VALUE ? Number(first.value) : first.value;
  }
  if (strict && received.size !== objects.length) {
    log("error", `${device.identity.deviceName} (${protocolLabel(device)}): Incomplete BACnet read response`);
    return false;
  }
  if (missing.length > 0) {
    if (!ok) return false;
    return createThenRead(missing);
  }
  if (ok) {
    log("info", `${device.identity.deviceName} (${protocolLabel(device)}): Read downlink BACNet objects: ${objects.map((object) => object.objectName).join(", ")}`, undefined, "down");
  }
  return ok;
}

// Native BACnet adapter: creates missing mapped objects and initializes each before continuing.
async function createAndWriteObjects(client, device, objects, previousValues, log, getInitialValues) {
  const address = controllerAddress(device);
  const names = objects.map((object) => object.objectName).join(", ");
  log("info", `${device.identity.deviceName} (${protocolLabel(device)}): Creating BACnet objects: ${names}`, undefined, "creation");

  const initialValues = objects.some((object) => object.dataDirection === "downlink")
    ? await getInitialValues?.(device).catch(() => ({})) ?? {}
    : {};

  // One CreateObject request per object, awaited (ACK) before the next one.
  for (const object of objects) {
    try {
      await createObject(client, address, object, downlinkValue(device, object, previousValues, initialValues));
    } catch (error) {
      log("error", `${device.identity.deviceName} (${protocolLabel(device)}): Error creating BACnet object ${object.objectName}: ${describeError(error)}`);
      return false;
    }
  }
  return true;
}

// Native BACnet adapter: returns the shared UDP client used for controller reads, writes, and discovery.
function getClient(timeout) {
  if (!sharedClient) {
    const client = new Bacnet({ apduTimeout: timeout });
    // A socket error leaves the client unusable: drop it so the next message creates a new one.
    client.on("error", () => {
      if (sharedClient === client) sharedClient = null;
      try { client.close(); } catch { /* already closed */ }
    });
    sharedClient = client;
  }
  return sharedClient;
}

// Native BACnet adapter: formats a device profile's BMS address for the BACnet client.
function controllerAddress(device) {
  return { address: `${device.controller.ipAddress}:${BACNET_PORT}` };
}

// Native BACnet adapter: converts a configured BACnet object into the library's object identifier shape.
function objectId(object) {
  return { type: object.objectType, instance: object.instanceNum };
}

// Native BACnet adapter: encodes a mapped value using the BACnet application tag for its object type.
function toAppData(object) {
  const value = Number(object.value);
  return object.objectType === ObjectType.ANALOG_VALUE
    ? { type: ApplicationTag.REAL, value }
    : { type: ApplicationTag.ENUMERATED, value };
}

// Native BACnet adapter: selects the configured objects for one uplink or downlink operation.
function objectsOf(device, dataDirection) {
  return Object.values(device.bacnet.objects).filter((object) => object.dataDirection === dataDirection);
}

// Native BACnet adapter: turns BACnet error class and code values into a readable diagnostic.
function describeBacnetCode(errorClass, errorCode) {
  if (errorCode === ErrorCode.UNKNOWN_OBJECT) return "The BACnet object does not exist in the controller";
  const className = getEnumName(ErrorClass, errorClass) ?? errorClass;
  const codeName = getEnumName(ErrorCode, errorCode) ?? errorCode;
  return `BACnet error ${className} / ${codeName}`;
}

// Native BACnet adapter: recognizes unknown-object errors across library response formats.
function isUnknownObject(error) {
  const errorClass = error?.errorClass ?? error?.value?.errorClass;
  const errorCode = error?.errorCode ?? error?.value?.errorCode;
  if (errorCode !== undefined) {
    return Number(errorCode) === ErrorCode.UNKNOWN_OBJECT
      && (errorClass === undefined || Number(errorClass) === ErrorClass.OBJECT);
  }

  const message = error?.message || String(error);
  if (/\bunknown[\s_-]*object\b/i.test(message)) return true;
  const classMatch = message.match(/\bclass\s*[:=]?\s*(\d+)/i);
  const codeMatch = message.match(/\bcode\s*[:=]?\s*(\d+)/i);
  return classMatch?.[1] === "1" && codeMatch?.[1] === "31";
}

// Native BACnet adapter: formats protocol errors consistently for application logs.
function describeError(error) {
  const message = error?.message || String(error);
  const errorClass = error?.errorClass ?? error?.value?.errorClass;
  const errorCode = error?.errorCode ?? error?.value?.errorCode;
  if (errorClass !== undefined && errorCode !== undefined) {
    const description = describeBacnetCode(Number(errorClass), Number(errorCode));
    return message === "[object Object]" ? description : `${description} (${message})`;
  }
  const match = message.match(/Class\s*[:=]?\s*(\d+).*?Code\s*[:=]?\s*(\d+)/i);
  return match ? `${describeBacnetCode(Number(match[1]), Number(match[2]))} (${message})` : message;
}

// Native BACnet adapter: creates an object with its name and initial value in one request. The index and priority
// must be explicit: @bacnet-js/client encodes them as 0 when omitted, which controllers reject.
function createObject(client, address, object, value) {
  // Native BACnet adapter: builds a property reference with explicit array index and priority.
  const property = (id, appData) => ({ property: { id, index: ARRAY_ALL }, value: [appData], priority: NO_PRIORITY });
  return client.createObject(address, objectId(object), [
    property(PropertyIdentifier.OBJECT_NAME, { type: ApplicationTag.CHARACTER_STRING, value: object.objectName }),
    property(PropertyIdentifier.PRESENT_VALUE, toAppData({ ...object, value }))
  ]);
}

// Native BACnet adapter: chooses a new downlink object's initial value from its controlling schedule, history, or profile.
function downlinkValue(device, object, previousValues, initialValues = {}) {
  if (object.dataDirection !== "downlink") return object.value;
  const entry = Object.entries(device.bacnet.objects).find(([, candidate]) => candidate === object);
  const previous = entry && previousValues?.[device.identity.deviceName]?.bacnet?.objects?.[entry[0]]?.value;
  // A schedule that controls the object wins over the last known value and the profile default.
  return (entry && initialValues[entry[0]]) ?? previous ?? object.value;
}

async function readPollingDownlinks(device, { client, timeout = DEFAULT_TIMEOUT_MS, log = () => {} } = {}) {
  return readDownlinkObjects(client ?? getClient(timeout), device, {}, log, undefined, false, true);
}

module.exports = { processBacnet, getClient, describeError, isUnknownObject, readPollingDownlinks };
