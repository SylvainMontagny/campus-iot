const { isDeepStrictEqual } = require("node:util");

function createPayloadCatalog() {
  const catalog = new Map();

  function get() {
    return Object.fromEntries([...catalog].map(([profile, names]) => [profile, [...names]]));
  }

  function record({ deviceProfile, payloadNames }) {
    if (!catalog.has(deviceProfile)) catalog.set(deviceProfile, new Set());
    const names = catalog.get(deviceProfile);
    for (const name of payloadNames) names.add(name);
  }

  function updateProfiles(previousProfiles, nextProfiles) {
    for (const [name, previous] of Object.entries(previousProfiles)) {
      if (!Object.hasOwn(nextProfiles, name)) {
        catalog.delete(name);
      } else if (!isDeepStrictEqual(previous, nextProfiles[name]) && catalog.has(name)) {
        catalog.set(name, new Set());
      }
    }
  }

  return { get, record, updateProfiles };
}

module.exports = { createPayloadCatalog };
