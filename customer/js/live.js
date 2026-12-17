/* Payra customer site: the link to the operations bridge.
   When the site is opened through the operator's bridge (http://<bridge>:8080/customer/), orders go to
   the operator and the tracking page shows the real drone. Anywhere else (GitHub Pages, a file on
   disk) there is no bridge, this file does nothing, and flights are simulated as before.

   The tracking page reads one object per order. Payra.sim.orderState() makes it from a clock; this
   file makes the same object from the order's stage at the operator's desk and the drone's telemetry. */
(function () {
  "use strict";
  var P = window.Payra, SIM = P.sim, G = P.geo, C = P.config;
  var live = { on: false, info: null, cache: {} };
  /* The drone waits on the restaurant's pad while the order is placed, the kitchen packs it ("accepted") and
     the customer goes to their marker ("waiting"). "missed": they didn't in time, so it never left. */
  var SEG_OF = { placed: "confirm", accepted: "load", waiting: "wait", missed: "missed", to_customer: "cruise", at_customer: "scan", lowering: "lower",
                 released: "release", returning: "back", done: "done", cancelled: "confirm" };
  var ACTIVE = ["placed", "accepted", "waiting", "to_customer", "at_customer", "lowering", "released", "returning"];

  function waitStep() {
    for (var i = 0; i < SIM.STEPS.length; i++) if (SIM.STEPS[i].key === "waiting") return i;
    return 1;
  }

  function api(method, path, body) {
    return fetch(path, { method: method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); });
  }

  /* Is there a bridge behind this page? Resolves true or false; never rejects. */
  live.init = function () {
    if (location.protocol.indexOf("http") !== 0) return Promise.resolve(false);
    return api("GET", "/api/hello").then(function (r) {
      if (!r.ok || !r.body || r.body.payra !== true) return false;
      live.on = true;
      live.info = r.body;
      var pad = r.body.pad;                     // where the bridge's drone stands: its restaurant's pad
      if (C.testBuild && pad && pad.lat != null) live.home = P.restaurantOnPad({ lat: pad.lat, lng: pad.lon });
      setInterval(live.refresh, 1000);
      return live.refresh().then(function () { return true; });
    }).catch(function () { return false; });
  };

  /* Hand an order to the operator. Resolves { ok, error }. */
  live.send = function (order, profile) {
    return api("POST", "/api/orders", {
      id: order.id, customer: profile.name, phone: profile.phone, markerId: order.markerId, total: order.total, grams: order.grams,
      rest: order.rest, drop: order.drop, items: order.items.map(function (i) { return { name: i.name, qty: i.qty }; })
    }).then(function (r) {
      if (r.ok) live.cache[order.id] = { id: order.id, stage: "placed", drone: null };
      return { ok: r.ok, taken: r.status === 409, error: (r.body && r.body.error) || "The operations desk could not be reached." };
    }).catch(function () { return { ok: false, error: "The operations desk could not be reached." }; });
  };

  /* "I'm at my marker": the bridge starts the flight the operator has already put on the drone. Resolves { ok, error }. */
  live.here = function (order) {
    return api("POST", "/api/orders/" + encodeURIComponent(order.id) + "/here").then(function (r) {
      if (r.ok) { var c = live.cache[order.id]; if (c) c.here = true; }
      return { ok: r.ok, error: (r.body && r.body.error) || "The operations desk could not be reached." };
    }).catch(function () { return { ok: false, error: "The operations desk could not be reached." }; });
  };

  live.cancel = function (order) {
    return api("POST", "/api/orders/" + encodeURIComponent(order.id) + "/cancel").then(function (r) { return !!(r.ok && r.body.cancelled); }).catch(function () { return false; });
  };

  /* Ask the bridge about every order of ours that is still in progress. */
  live.refresh = function () {
    var mine = P.store.session() ? P.store.orders().filter(function (o) {
      return o.live && !o.cancelledAt && ACTIVE.indexOf((live.cache[o.id] || { stage: "placed" }).stage) >= 0;
    }) : [];
    return Promise.all(mine.map(function (o) {
      return api("GET", "/api/orders/" + encodeURIComponent(o.id)).then(function (r) {
        if (!r.ok) return;
        r.body.at = Date.now();                   // window_left counts from this answer
        live.cache[o.id] = r.body;
        if (r.body.stage === "cancelled" && !o.cancelledAt) { o.cancelledAt = Date.now(); P.store.saveOrder(o); }   // the operator turned it down
        if (r.body.stage === "done" && !o.liveDone) { o.liveDone = true; P.store.saveOrder(o); }                     // remembered once the bridge forgets
        if (r.body.stage === "missed" && !o.missedAt) { o.missedAt = Date.now(); P.store.saveOrder(o); }
      }).catch(function () { /* keep the last answer */ });
    }));
  };

  live.canCancel = function (order) {
    var stage = (live.cache[order.id] || { stage: "placed" }).stage;
    return !order.cancelledAt && (stage === "placed" || stage === "accepted");
  };

  /* The drone's state for one order, in the shape the tracking page expects. */
  live.state = function (order) {
    var plan = order.plan, c = live.cache[order.id] || { stage: order.liveDone ? "done" : order.missedAt ? "missed" : "placed" }, d = c.drone;
    var seg = SEG_OF[c.stage] || "confirm";
    if (seg === "missed") {
      return { live: true, missed: true, done: true, delivered: false, seg: "missed", segProgress: 1, step: waitStep(), t: 0,
               pos: plan.rest, alt: 0, speed: 0, vspeed: 0, heading: G.bearing(plan.rest, plan.drop), tether: 0, boxAlt: 0,
               etaFood: 0, etaHome: 0, toRestaurant: 0, toCustomer: G.dist(plan.rest, plan.drop), over: "restaurant",
               markerLocked: false, scanning: false, foodOnBoard: false };
    }
    var hover = c.hover_alt || plan.h;
    var parked = { confirm: plan.rest, load: plan.rest, wait: plan.rest, cruise: plan.rest, scan: plan.drop, lower: plan.drop,
                   release: plan.drop, back: plan.drop, done: plan.rest }[seg];
    var pos = d && d.lat != null ? { lat: d.lat, lng: d.lon } : parked;
    var alt = d && d.alt_m != null ? Math.max(0, d.alt_m) : (seg === "scan" || seg === "lower" || seg === "release" ? hover : 0);
    var tether = d && d.tether_m != null ? d.tether_m : (seg === "release" ? alt : 0);
    if (seg === "cruise" && d && !d.flying) seg = "takeoff";
    if ((seg === "back" && tether > 0.3) || (seg === "release" && c.raising)) seg = "retract";
    if (seg === "release") tether = Math.max(tether, alt);                 // the operator confirmed the box is down

    var step = seg === "done" ? SIM.STEPS.length : 0;
    SIM.STEPS.forEach(function (s, i) { if (s.segs.indexOf(seg) >= 0) step = i; });
    var after = function (k) { return SIM.startOf(plan, "release") - SIM.startOf(plan, k) - SIM.pending(plan, SIM.startOf(plan, k)); };
    var left = seg === "wait" && c.window_left != null ? Math.max(0, c.window_left - (Date.now() - (c.at || Date.now())) / 1000) : null;
    var toR = G.dist(pos, plan.rest), toC = G.dist(pos, plan.drop), v = plan.speed;
    var boxAlt = Math.max(0, alt - tether);
    var eta = seg === "confirm" ? after("confirm") : seg === "load" ? after("load") : seg === "wait" ? SIM.flightSeconds(plan)
      : seg === "takeoff" || seg === "cruise" ? toC / v + after("descend")
      : seg === "scan" ? after("scan") : seg === "lower" ? boxAlt / C.tetherLowerRate : 0;
    var overCustomer = ["scan", "lower", "release", "retract"].indexOf(seg) >= 0;
    return {
      live: true, hover: hover, seg: seg, segProgress: 0, step: step, t: seg === "done" ? plan.total : SIM.startOf(plan, seg),
      done: seg === "done", delivered: c.stage === "returning" || c.stage === "done" || seg === "retract",
      pos: pos, alt: alt, speed: d && d.groundspeed_mps != null ? d.groundspeed_mps : 0, vspeed: 0,
      heading: d && d.heading_deg != null ? d.heading_deg : G.bearing(plan.rest, plan.drop),
      tether: tether, boxAlt: boxAlt, etaFood: Math.max(0, eta), etaHome: toR / v + 20,
      toRestaurant: toR, toCustomer: toC,
      over: overCustomer ? "customer" : /^(confirm|load|wait|takeoff|done)$/.test(seg) ? "restaurant" : "air",
      windowLeft: left, windowSeconds: c.window_s || C.waitSeconds, here: !!c.here,
      markerLocked: seg === "lower" || seg === "release" || seg === "retract", scanning: seg === "scan",
      foodOnBoard: ["takeoff", "cruise", "scan", "lower"].indexOf(seg) >= 0
    };
  };

  P.live = live;
})();
