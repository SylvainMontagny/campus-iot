const test = require("node:test");
const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { EventEmitter, once } = require("node:events");
const bacnet = require("@bacnet-js/client");
const { discoverBmsDevices, localBroadcastAddresses } = require("../src/bms-connections/adapters/bacnet/discovery");

test("calculates broadcasts for all local IPv4 networks, including link-local networks", () => {
  const interfaces = {
    ethernet: [{ family: "IPv4", address: "169.254.1.5", netmask: "255.255.0.0", internal: false }],
    wifi: [{ family: "IPv4", address: "192.168.3.8", netmask: "255.255.255.0", internal: false }],
    loopback: [{ family: "IPv4", address: "127.0.0.1", netmask: "255.0.0.0", internal: true }]
  };
  assert.deepEqual(localBroadcastAddresses(interfaces), ["169.254.255.255", "192.168.3.255"]);
});

test("sends a BACnet broadcast and discovers a device answering the ephemeral port", async () => {
  const socket = dgram.createSocket("udp4");
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  const packets = [];
  const transport = new EventEmitter();
  transport.open = () => {};
  transport.close = () => socket.close();
  transport.getMaxPayload = () => 1482;
  transport.send = (buffer, length, receiver) => {
    const [address, port] = receiver.split(":");
    socket.send(buffer, 0, length, Number(port), address);
  };
  socket.on("message", (message, remote) => {
    packets.push(Buffer.from(message));
    transport.emit("message", message, `${remote.address}:${remote.port}`);
  });
  const device = new bacnet.default({ transport });
  const shared = new EventEmitter();
  device.on("error", (error) => { throw error; });
  device.on("whoIs", ({ header }) => {
    shared.emit("iAm", {
      header: { sender: { address: `127.0.0.1:${socket.address().port}` } },
      payload: { deviceId: 123 }
    });
    device.iAmResponse(header.sender, 123, bacnet.Segmentation.NO_SEGMENTATION, 1);
  });
  device.on("readProperty", ({ header, invokeId, payload }) => {
    device.readPropertyResponse(header.sender, invokeId, payload.objectId, payload.property, {
      type: bacnet.ApplicationTag.CHARACTER_STRING, value: "Controller"
    });
  });
  try {
    const result = await discoverBmsDevices({
      client: shared,
      broadcastAddresses: [`127.0.0.1:${socket.address().port}`],
      windowMs: 250,
      nameTimeout: 1500
    });
    assert.equal(packets[0][1], bacnet.BvlcResultPurpose.ORIGINAL_BROADCAST_NPDU);
    assert.deepEqual(result, [{ deviceName: "Controller", ipAddress: "127.0.0.1", deviceId: 123 }]);
    assert.equal(shared.listenerCount("iAm"), 0);
    assert.equal(shared.listenerCount("error"), 0);
  } finally {
    device.close();
  }
});

test("reports discovery socket errors instead of returning an empty list", async () => {
  const shared = new EventEmitter();
  const operation = discoverBmsDevices({
    client: shared,
    broadcastAddresses: ["127.0.0.1:47808"],
    windowMs: 500,
    nameTimeout: 50
  });
  setTimeout(() => shared.emit("error", new Error("socket unavailable")), 30);
  await assert.rejects(operation, /Cannot send the Who-Is:/);
  assert.equal(shared.listenerCount("error"), 0);
});
