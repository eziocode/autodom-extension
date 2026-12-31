/**
 * AutoDOM — the part of emulation-domain.js that runs as code of the page
 *
 * What a page can ask its own window: navigator.userAgent, appVersion and onLine,
 * and its location. It stays in the page, and answers as the browser does while
 * nothing is emulated. The values come as JSON through a function that the add-on's
 * own world takes away at once, so the page cannot call it.
 */
(() => {
  "use strict";

  const LINK = "__autodomEmulationLink"; // taken by _emulateInPage in emulation-domain.js
  const { apply } = Reflect;
  const { parse, stringify } = JSON;
  const { permissions } = navigator;
  const { query } = globalThis.Permissions?.prototype ?? {};
  // { userAgent, offline, geolocation: { latitude, longitude, accuracy } }, all optional, and
  // own: the browser's user agent. A document goes on saying what its request said.
  let now = {};

  // A Proxy has the name, length and text of the browser's own function.
  const wrap = (own, answer) => new Proxy(own, { __proto__: null, apply: answer });

  function getter(name, value) {
    const own = Object.getOwnPropertyDescriptor(Navigator.prototype, name);
    if (!own?.configurable) return;
    const get = wrap(own.get, (target, self, args) => {
      const real = apply(target, self, args); // also throws what the browser throws
      return value() ?? real;
    });
    Object.defineProperty(Navigator.prototype, name, { ...own, get });
  }
  getter("userAgent", () => now.userAgent ?? now.own);
  getter("appVersion", () => now.userAgent?.replace(/^Mozilla\//, ""));
  getter("onLine", () => (now.offline ? false : null));

  // ─── Location ───────────────────────────────────────────────

  const geo = globalThis.Geolocation?.prototype;
  const own = geo && { get: geo.getCurrentPosition, watch: geo.watchPosition, clear: geo.clearWatch };
  const watches = new Map(); // the page's id -> { args, over, real: the browser's id while it does the watching }
  let nextId = 2 ** 30; // far from the browser's own

  function like(Class, values) {
    const object = Object.create(Class.prototype);
    for (const [name, value] of Object.entries(values)) Object.defineProperty(object, name, { value, enumerable: true });
    return Object.defineProperty(object, "toJSON", { value: () => ({ ...values }) });
  }
  function position({ latitude, longitude, accuracy }) {
    const coords = like(GeolocationCoordinates, { latitude, longitude, accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null });
    return like(GeolocationPosition, { coords, timestamp: Date.now() });
  }

  const call = (fn, value) => {
    try {
      if (typeof fn === "function") fn(value);
    } catch (err) {
      reportError(err);
    }
  };

  // Later, as the browser does. Where the user or the site forbids it, it stays forbidden.
  async function answer([success, failure], watch) {
    const { state } = await apply(query, permissions, [{ name: "geolocation" }]).catch(() => ({}));
    if (watch?.over) return;
    // Cleared meanwhile. moveWatches() has seen to the watches.
    if (!now.geolocation) return watch ? undefined : apply(own.get, navigator.geolocation, [success, failure]);
    if (state === "denied" || !isSecureContext) call(failure, like(GeolocationPositionError, { code: 1, message: "User denied geolocation prompt" }));
    else call(success, position(now.geolocation));
  }

  // Wrong arguments, or another window's object: the browser's function says so.
  const isOurs = (self, args) => self === navigator.geolocation && typeof args[0] === "function";

  if (geo) {
    geo.getCurrentPosition = wrap(own.get, (target, self, args) => (now.geolocation && isOurs(self, args) ? void answer(args) : apply(target, self, args)));
    geo.watchPosition = wrap(own.watch, (target, self, args) => {
      if (!isOurs(self, args)) return apply(target, self, args);
      const watch = { args, real: null, over: false };
      const id = nextId++;
      if (now.geolocation) answer(args, watch);
      else watch.real = apply(target, self, args);
      watches.set(id, watch);
      return id;
    });
    geo.clearWatch = wrap(own.clear, (target, self, args) => {
      const watch = watches.get(args[0]);
      if (!watch) return apply(target, self, args);
      watches.delete(args[0]);
      watch.over = true;
      if (watch.real !== null) apply(target, self, [watch.real]);
    });
  }

  // A running watch goes on with the new place, or with the browser's when that ends.
  function moveWatches() {
    for (const watch of watches.values()) {
      if (now.geolocation) {
        if (watch.real !== null) apply(own.clear, navigator.geolocation, [watch.real]);
        watch.real = null;
        answer(watch.args, watch);
      } else watch.real ??= apply(own.watch, navigator.geolocation, watch.args);
    }
  }

  // ─── New values ─────────────────────────────────────────────

  function set(json) {
    const before = now;
    now = parse(json);
    if (stringify(before.geolocation) !== stringify(now.geolocation)) moveWatches();
    if (Boolean(before.offline) !== Boolean(now.offline)) dispatchEvent(new Event(now.offline ? "offline" : "online"));
  }
  Object.defineProperty(window, LINK, { value: set, configurable: true });
})();
// Without this the page could read the add-on's address in the stack of an error.
//# sourceURL=emulation
