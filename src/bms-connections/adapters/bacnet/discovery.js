const os = require("node:os");
const dgram = require("node:dgram");
const { EventEmitter } = require("node:events");
const { getClient, describeError } = require("./device-communication");

const DISCOVERY_WINDOW_MS = 3000;
const NAME_TIMEOUT_MS = 4000;
const BACNET_PORT = 47808;

const hostOf = (address) => String(address ?? "").replace(/:\d+$/, "");
const toInt = (ip) => ip.split(".").reduce((total, part) => ((total << 8) | Number(part)) >>> 0, 0);
const toIp = (int) => [24, 16, 8, 0].map((shift) => (int >>> shift) & 255).join(".");

function localBroadcastAddresses(interfaces = os.networkInterfaces()) {
  const result = new Set();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      result.add(toIp((toInt(entry.address) | (~toInt(entry.netmask) >>> 0)) >>> 0));
    }
  }
  return [...result];
}

// The client library's addressed Who-Is uses a unicast or BBMD BVLC function.
// This transport sends its normal broadcast packet to each local subnet instead.
class DiscoveryTransport extends EventEmitter {
  constructor(addresses) {
    super();
    this.addresses = addresses.length ? addresses : ["255.255.255.255"];
    this.socket = dgram.createSocket("udp4");
    this.socket.on("error", (error) => this.emit("error", error));
    this.socket.on("message", (message, remote) => {
      this.emit("message", message, remote.port === BACNET_PORT ? remote.address : `${remote.address}:${remote.port}`);
    });
  }

  open() {
    this.socket.bind(0, () => {
      try {
        this.socket.setBroadcast(true);
      } catch (error) {
        this.emit("error", error);
        return;
      }
      this.emit("listening");
    });
  }

  getMaxPayload() { return 1482; }

  send(buffer, length, receiver) {
    const destinations = receiver ? [receiver] : this.addresses;
    for (const destination of destinations) {
      const [address, port] = destination.split(":");
      this.socket.send(buffer, 0, length, Number(port) || BACNET_PORT, address, (error) => {
        if (error) this.emit("error", error);
      });
    }
  }

  close() {
    try {
      this.socket.close();
    } catch (error) {
      if (error.code !== "ERR_SOCKET_DGRAM_NOT_RUNNING") throw error;
    }
  }
}

/** Discovers BACnet devices with Who-Is and returns their names, addresses, and IDs. */
async function discoverBmsDevices({ client, bacnet, broadcastAddresses, windowMs = DISCOVERY_WINDOW_MS, nameTimeout = NAME_TIMEOUT_MS } = {}) {
  const library = bacnet ?? require("@bacnet-js/client");
  const { ObjectType, PropertyIdentifier } = library;
  const found = new Map();
  const onIAm = (content) => {
    const payload = content?.payload;
    const sender = content?.header?.sender;
    if (!payload || !Number.isInteger(payload.deviceId) || !sender?.address) return;
    found.set(`${sender.address}|${sender.net ?? ""}|${sender.adr ?? ""}|${payload.deviceId}`, { sender, deviceId: payload.deviceId });
  };

  let sharedClient;
  let discoveryClient;
  let windowTimer;
  let rejectError;
  const errorPromise = new Promise((_resolve, reject) => { rejectError = reject; });
  const onError = (error) => rejectError(new Error(`Cannot send the Who-Is: ${describeError(error)}`));
  try {
    sharedClient = client ?? getClient();
    const transport = new DiscoveryTransport(broadcastAddresses ?? localBroadcastAddresses());
    discoveryClient = new library.default({ transport, apduTimeout: nameTimeout });
    sharedClient.on("iAm", onIAm);
    sharedClient.on("error", onError);
    discoveryClient.on("iAm", onIAm);
    discoveryClient.on("error", onError);
    await Promise.race([new Promise((resolve) => discoveryClient.once("listening", resolve)), errorPromise]);
    discoveryClient.whoIs();
    await Promise.race([new Promise((resolve) => { windowTimer = setTimeout(resolve, windowMs); }), errorPromise]);

    const devices = await Promise.race([Promise.all([...found.values()].map(async ({ sender, deviceId }) => {
      let deviceName = "";
      let timeout;
      try {
        const target = { ...sender, address: sender.address.includes(":") ? sender.address : `${sender.address}:${BACNET_PORT}` };
        const result = await Promise.race([
          discoveryClient.readProperty(target, { type: ObjectType.DEVICE, instance: deviceId }, PropertyIdentifier.OBJECT_NAME),
          new Promise((_resolve, reject) => { timeout = setTimeout(() => reject(new Error("timeout")), nameTimeout); })
        ]);
        deviceName = String(result.values?.[0]?.value ?? "");
      } catch {
        // A device may answer Who-Is without allowing its name to be read.
      } finally {
        clearTimeout(timeout);
      }
      return { deviceName, ipAddress: hostOf(sender.address), deviceId };
    })), errorPromise]);
    return devices.sort((a, b) => a.deviceName.localeCompare(b.deviceName, undefined, { numeric: true }) || a.deviceId - b.deviceId);
  } catch (error) {
    if (error?.message?.startsWith("Cannot send the Who-Is:")) throw error;
    throw new Error(`Cannot send the Who-Is: ${describeError(error)}`);
  } finally {
    clearTimeout(windowTimer);
    sharedClient?.removeListener("iAm", onIAm);
    sharedClient?.removeListener("error", onError);
    if (discoveryClient) {
      discoveryClient.removeListener("iAm", onIAm);
      discoveryClient.close();
    }
  }
}

module.exports = { discoverBmsDevices, localBroadcastAddresses };
