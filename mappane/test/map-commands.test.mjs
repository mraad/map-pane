import assert from "node:assert/strict";
import { test } from "node:test";
import { addGraphics, goToLocation, login, portalBasemaps, portalItem, saveWebMap } from "../web/map-commands.js";

test("portal basemaps need a sign-in", async () => {
  assert.deepEqual(portalItem("item"), { id: "item" });
  assert.equal(await portalBasemaps(), undefined);
});

test("go_to rejects a blank location before navigating", async () => {
  const view = { goTo: async () => assert.fail("must not move"), extent: { toJSON: () => ({}) } };
  await assert.rejects(goToLocation(view, " "), /go_to/);
});

test("go_to geocodes the best location, fits its extent, and reports no matches or service failures", async (t) => {
  const previous = globalThis.$arcgis;
  t.after(() => { globalThis.$arcgis = previous; });
  const extent = { xmin: -98, ymin: 30, xmax: -97, ymax: 31, spatialReference: { wkid: 4326 } };
  let candidates = [{ address: "Austin, Texas", score: 100, location: { x: -97.74, y: 30.27 }, extent }];
  let navigated = 0;
  globalThis.$arcgis = { import: async (name) => {
    assert.equal(name, "@arcgis/core/rest/locator.js");
    return { addressToLocations: async (url, params) => {
      assert.equal(url, "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer");
      assert.deepEqual(params, { address: { SingleLine: "Austin" }, maxLocations: 1, outSpatialReference: { wkid: 4326 } });
      if (candidates instanceof Error) throw candidates;
      return candidates;
    } };
  } };
  const view = { extent: { toJSON: () => extent }, goTo: async (target) => {
    assert.deepEqual(target, extent);
    navigated++;
  } };
  const location = " Austin ";
  assert.deepEqual(await goToLocation(view, location), { address: "Austin, Texas", score: 100, extent });
  candidates = [];
  await assert.rejects(goToLocation(view, location), /No location found/);
  candidates = new Error("Geocoder unavailable");
  await assert.rejects(goToLocation(view, location), /Geocoder unavailable/);
  assert.equal(navigated, 1);
});

test("graphics preserve properties while assigning unique safe field names", async (t) => {
  const previous = globalThis.$arcgis;
  t.after(() => { globalThis.$arcgis = previous; });
  class FeatureLayer {
    constructor(options) { Object.assign(this, options); }
    createPopupTemplate() { return {}; }
    async load() {}
  }
  globalThis.$arcgis = { import: async () => FeatureLayer };
  let layers;
  const properties = { "a-b": 1, "a b": 2, __oid: 3, "1st": 4, "": 5, ["__proto__"]: "kept", absent: null, id: 6, ID: "six", __OID: 8 };
  const original = structuredClone(properties);
  await addGraphics({ map: { addMany: (value) => { layers = value; } } }, {
    data: { type: "FeatureCollection", features: [properties, { "a-b": 7 }].map((properties) =>
      ({ type: "Feature", properties, geometry: { type: "Point", coordinates: [1, 2] } })) },
  });
  assert.deepEqual(layers[0].fields.map(({ name }) => name), ["__oid", "a_b", "a_b_", "__oid_", "_1st", "field", "__proto___", "id", "ID_", "__OID__"]);
  assert.deepEqual(layers[0].source[0].attributes, { __oid: 1, a_b: 1, a_b_: 2, __oid_: 3, _1st: 4, field: 5, __proto___: "kept", id: 6, ID_: "six", __OID__: 8 });
  assert.deepEqual(layers[0].source[1].attributes, { __oid: 2, a_b: 7 });
  assert.deepEqual(properties, original);
});

test("a malformed later table releases previously constructed layers", async (t) => {
  const previous = globalThis.$arcgis;
  t.after(() => { globalThis.$arcgis = previous; });
  let destroyed = 0;
  class GraphicsLayer {
    destroy() { destroyed++; }
  }
  globalThis.$arcgis = { import: async () => GraphicsLayer };
  const layers = [
    { data: { type: "FeatureCollection", features: [] } },
    { data: { type: "Point", coordinates: [] } },
  ];
  await assert.rejects(addGraphics({}, { layers }), /Coordinates/);
  assert.equal(destroyed, 1);
});

test("save-webmap needs a sign-in, saves a basemap-only WebMap, then writes every layer's JSON in map order", async (t) => {
  const previous = globalThis.$arcgis;
  t.after(() => { globalThis.$arcgis = previous; });
  const previousLocation = globalThis.location;
  globalThis.location = new URL("http://127.0.0.1:12345/");
  t.after(() => { if (previousLocation) globalThis.location = previousLocation; else delete globalThis.location; });
  const json = (value) => ({ toJSON: () => value, clone: () => value });
  const local = { id: "local", title: "Wells", type: "feature", opacity: 1, visible: true, geometryType: "point", objectIdField: "__oid",
    fields: [json({ name: "__oid", type: "esriFieldTypeOID" })], renderer: json({ type: "simple" }), definitionExpression: "__oid > 1",
    source: { toArray: () => [{ geometry: json({ x: 1, y: 2 }), attributes: { __oid: 1 } }] } };
  // No clone(): most SDK 6.0 layers have none, so save-webmap writes toJSON() instead.
  const service = { id: "service", type: "map-image", url: "https://example.com/MapServer", toJSON: () => ({ id: "service", layerType: "ArcGISMapServiceLayer" }) };
  let layers = [local, service];
  let descendants = [];
  const view = { map: { layers: { toArray: () => layers }, allLayers: { toArray: () => [...layers, ...descendants] }, basemap: json("basemap") }, viewpoint: json("viewpoint"), spatialReference: json("sr") };
  let created, updated;
  globalThis.$arcgis = { import: async (name) => {
    if (name.endsWith("Portal.js")) return class { constructor({ url }) { this.url = url; } async load() {} };
    return class WebMap {
      constructor(props) { created = props; }
      async updateFrom(target) { assert.equal(target, view); }
      async saveAs({ title, portal }) {
        return { id: "item1", title, owner: "me", access: "private", portal,
          fetchData: async () => ({ operationalLayers: [], version: "2.x" }), update: async ({ data }) => { updated = data; } };
      }
    };
  } };
  const input = { title: "Wells" };
  await assert.rejects(saveWebMap(view, input), /needs a sign-in/);
  await login({ registerToken() {} }, { portalUrl: "https://portal.example.com/", clientId: "c", token: "t", expires: Date.now() + 3_600_000, userId: "me" });
  layers = [{ title: "Mixed", type: "graphics" }];
  await assert.rejects(saveWebMap(view, input), /Mixed has mixed geometry/);
  assert.deepEqual(portalItem("item"), { id: "item", portal: { url: "https://portal.example.com" } });
  // A Parquet layer's files are in data.urls, a Collection.
  layers = [{ title: "Stations", type: "parquet", data: { urls: { toArray: () => ["https://example.com/a.parquet", "/files/key/b.parquet"] } } }];
  await assert.rejects(saveWebMap(view, input), /local bridge: Stations/);
  assert.equal(created, undefined);
  layers = [{ title: "Sites", type: "csv", url: "/files/key/sites.csv" }];
  await assert.rejects(saveWebMap(view, input), /local bridge: Sites/);
  assert.equal(created, undefined);
  layers = [{ title: "Group", type: "group" }];
  descendants = [{ title: "Nested CSV", type: "csv", url: "/files/key/nested.csv" }];
  await assert.rejects(saveWebMap(view, input), /local bridge: Nested CSV/);
  assert.equal(created, undefined);
  descendants = [];
  layers = [local, service];
  assert.deepEqual(await saveWebMap(view, input), {
    id: "item1", title: "Wells", owner: "me", access: "private", layers: 2, url: "https://portal.example.com/home/item.html?id=item1",
  });
  assert.deepEqual(Object.keys(created), ["basemap"]);
  assert.equal(updated.version, "2.x", "keeps the rest of the saved item data");
  assert.deepEqual(updated.operationalLayers.map((layer) => layer.id), ["local", "service"]);
  assert.equal(updated.operationalLayers[1].layerType, "ArcGISMapServiceLayer");
  const [{ layerDefinition, featureSet }] = updated.operationalLayers[0].featureCollection.layers;
  assert.equal(layerDefinition.geometryType, "esriGeometryPoint");
  assert.equal(layerDefinition.definitionExpression, "__oid > 1");
  assert.deepEqual(featureSet.features, [{ geometry: { x: 1, y: 2 }, attributes: { __oid: 1 } }]);
});

test("a login that arrives expired renews the token before it answers; a renewal with no lifetime is refused", async (t) => {
  const previous = { fetch: globalThis.fetch, error: console.error };
  t.after(() => { globalThis.fetch = previous.fetch; console.error = previous.error; });
  const registered = [];
  const identity = { registerToken: ({ token }) => registered.push(token) };
  let answer = { access_token: "new", expires_in: 3600 };
  let calls = 0;
  globalThis.fetch = async (url, { body, redirect }) => {
    assert.equal(redirect, "error");
    calls++;
    assert.equal(url, "https://portal.example.com/sharing/rest/oauth2/token");
    assert.equal(body.get("refresh_token"), "r");
    return { status: 200, json: async () => answer };
  };
  const credentials = { portalUrl: "https://portal.example.com", clientId: "c", token: "old", userId: "u", refreshToken: "r", expires: Date.now() - 1000 };
  const result = await login(identity, credentials);
  assert.ok(Date.parse(result.expires) > Date.now());
  assert.deepEqual(registered, ["new"]);
  // No expires_in: the old code set a NaN timer, which fires at once and repeats.
  answer = { access_token: "newer" };
  await assert.rejects(login(identity, credentials), /Token refresh failed/);
  await assert.rejects(login(identity, { ...credentials, refreshToken: undefined }), /Token expired/);
  assert.deepEqual(registered, ["new"]);
  assert.equal(calls, 2, "one renewal for each login, no retry loop");
  // Leaves no timer behind for the tests that follow.
  await login(identity, { ...credentials, refreshToken: undefined, expires: Date.now() + 3_600_000 });
});

// Runs after the save-webmap test signed in: the sign-in is module state.
test("after a sign-in, portal basemaps list the portal's gallery by item id", async (t) => {
  const previous = globalThis.$arcgis;
  t.after(() => { globalThis.$arcgis = previous; });
  let portalUrl;
  globalThis.$arcgis = { import: async (name) => {
    assert.ok(name.endsWith("Portal.js"));
    return class {
      constructor({ url }) { portalUrl = url; }
      async load() {}
      async fetchBasemaps() { return [{ title: "Topographic", portalItem: { id: "a".repeat(32) } }]; }
    };
  } };
  await login({ registerToken() {} }, { portalUrl: "https://portal.example.com/portal/", clientId: "c", token: "t", expires: Date.now() + 3_600_000, userId: "u" });
  assert.deepEqual(await portalBasemaps(), [{ id: "a".repeat(32), title: "Topographic" }]);
  assert.equal(portalUrl, "https://portal.example.com/portal");
});

test("a scheduled token refresh that fails is tried again until it succeeds", async (t) => {
  const previous = { fetch: globalThis.fetch, error: console.error };
  t.after(() => { globalThis.fetch = previous.fetch; console.error = previous.error; });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() }); // Date too: the 2-minute boundary stays exact
  console.error = () => {};
  const registered = [];
  const identity = { registerToken: ({ token }) => registered.push(token) };
  let calls = 0;
  globalThis.fetch = async () => {
    if (++calls === 1) throw new Error("network down");
    return { status: 200, json: async () => ({ access_token: "renewed", expires_in: 3600 }) };
  };
  const flush = () => new Promise((done) => setImmediate(done));
  // Expires in 2 minutes: the refresh is scheduled at the 10 s floor.
  await login(identity, { portalUrl: "https://portal.example.com", clientId: "c", token: "t", userId: "u", refreshToken: "r", expires: Date.now() + 120_000 });
  assert.deepEqual(registered, ["t"]);
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(registered, ["t"], "a failed refresh registers nothing");
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(calls, 2, "the failed refresh was tried again");
  assert.deepEqual(registered, ["t", "renewed"]);
  // Leaves no timer behind for the tests that follow.
  await login(identity, { portalUrl: "https://portal.example.com", clientId: "c", token: "t", userId: "u", expires: Date.now() + 3_600_000 });
});
