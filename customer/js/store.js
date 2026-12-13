/* Payra customer site: what the browser remembers (session, profile, cart, orders).
   Kept in localStorage under "payra.v2.*". Phase 2 replaces these functions with calls to the server. */
(function () {
  "use strict";
  var P = window.Payra, NS = "payra.v2.";
  var mem = {};                               // used when the browser refuses localStorage (private mode)

  function get(key, fallback) {
    var raw;
    try { raw = localStorage.getItem(NS + key); }
    catch (e) { return key in mem ? mem[key] : fallback; }
    if (raw == null) return key in mem ? mem[key] : fallback;
    try { return JSON.parse(raw); } catch (e) { return fallback; }
  }
  function set(key, value) {
    mem[key] = value;
    try { localStorage.setItem(NS + key, JSON.stringify(value)); } catch (e) { /* stays in mem */ }
  }
  function del(key) {
    delete mem[key];
    try { localStorage.removeItem(NS + key); } catch (e) { /* nothing stored */ }
  }
  function copy(o) { return JSON.parse(JSON.stringify(o)); }

  /* Version 1 data used a different marker and layout; it cannot be carried over. */
  try {
    Object.keys(localStorage).forEach(function (k) { if (k.indexOf("payra.v1.") === 0) localStorage.removeItem(k); });
  } catch (e) { /* no storage */ }

  /* A tester may have moved the sample restaurants (test builds only). Before restaurants had their own
     drones this was saved as "depot", the point they were laid out around. */
  var movedArea = get("area", null) || get("depot", null);
  if (movedArea && P.config.testBuild) P.setArea(movedArea);

  function account(username) {
    var u = String(username || "").trim().toLowerCase();
    return P.config.accounts.find(function (a) { return a.username === u; }) || null;
  }

  var store = {
    /* ---- sign-in ---- */
    session: function () {
      var s = get("session", null);
      return s && account(s.username) ? s : null;
    },
    signIn: function (username, password) {
      var a = account(username);
      if (!a || a.password !== String(password)) return false;
      set("session", { username: a.username, at: Date.now() });
      return true;
    },
    signOut: function () { del("session"); },
    user: function () { var s = store.session(); return s ? s.username : null; },

    /* ---- profile: the account's starting values, overlaid with what the customer saved.
            address.source says how the pin was set: "default" (a placeholder nobody chose),
            "gps", "pin" (dragged or tapped) or "coords" (typed). Orders need anything but "default". ---- */
    profile: function () {
      var a = account(store.user());
      if (!a) return null;
      var base = copy(a.profile), saved = get("profile." + a.username, {});
      var p = Object.assign(base, saved);
      var start = P.offset(P.config.area, a.profile.address.at[0], a.profile.address.at[1]);
      p.address = Object.assign(copy(a.profile.address), { lat: start.lat, lng: start.lng, source: "default", accuracy: null }, saved.address || {});
      delete p.address.at;
      /* Balconies are no longer served. A balcony's floor is not its roof, so the storeys are asked again. */
      if (!P.config.dropSpots[p.address.spot]) { p.address.spot = "rooftop"; p.address.storeys = ""; }
      if (p.address.storeys == null) p.address.storeys = "";
      delete p.address.floor;
      p.username = a.username;
      p.markerId = a.markerId;               // allocated with the account, never edited by the customer
      return p;
    },
    saveProfile: function (p) {
      set("profile." + store.user(), {
        name: p.name, phone: p.phone, address: p.address,
        markerDownloadedAt: p.markerDownloadedAt || null, markerSheet: p.markerSheet || null
      });
    },

    /* ---- cart: one restaurant per flight ---- */
    cart: function () {
      var c = get("cart." + store.user(), null);
      return c && c.items ? c : { restId: null, items: {} };
    },
    saveCart: function (c) { set("cart." + store.user(), c); },
    clearCart: function () { del("cart." + store.user()); },

    /* ---- orders, newest first ---- */
    orders: function () {
      var list = get("orders." + store.user(), []);
      return P.sim ? list.map(P.sim.upgrade) : list;
    },
    order: function (id) { return store.orders().find(function (o) { return o.id === id; }) || null; },
    saveOrder: function (o) {
      var list = store.orders(), i = list.findIndex(function (x) { return x.id === o.id; });
      if (i >= 0) list[i] = o; else list.unshift(o);
      set("orders." + store.user(), list);
    },
    nextOrderId: function () {
      var n = get("orderSeq", 1041) + 1;
      set("orderSeq", n);
      return "PY-" + n;
    },

    /* ---- test builds: lay the sample restaurants out around somewhere else ---- */
    moveArea: function (pt) {
      set("area", { lat: pt.lat, lng: pt.lng });
      del("depot");
      P.setArea(pt);
    },

    /* ---- look and feel ---- */
    theme: function () { return get("theme", null); },
    setTheme: function (t) { set("theme", t); },
    mapLayer: function (kind) { return get("layer." + kind, null); },
    setMapLayer: function (kind, name) { set("layer." + kind, name); }
  };

  P.store = store;
})();
