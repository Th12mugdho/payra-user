/* Payra customer site: the delivery flight model.
   There is no drone behind this build yet, so tracking is computed: a flight plan is laid out when
   the order is placed, and the drone's state is a pure function of the seconds elapsed since then.
   Reloading the page, or opening the order on another tab, therefore shows the same flight.
   Phase 2 swaps stateAt() for telemetry from the operator server; the pages only read its result. */
(function () {
  "use strict";
  var P = window.Payra, RAD = Math.PI / 180;

  var geo = {
    dist: function (a, b) {                               // metres, haversine
      var dLat = (b.lat - a.lat) * RAD, dLng = (b.lng - a.lng) * RAD;
      var s = Math.pow(Math.sin(dLat / 2), 2) +
        Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.pow(Math.sin(dLng / 2), 2);
      return 2 * 6371000 * Math.asin(Math.sqrt(s));
    },
    bearing: function (a, b) {                            // degrees clockwise from north
      var y = Math.sin((b.lng - a.lng) * RAD) * Math.cos(b.lat * RAD);
      var x = Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) -
        Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos((b.lng - a.lng) * RAD);
      return (Math.atan2(y, x) / RAD + 360) % 360;
    },
    lerp: function (a, b, f) { return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f }; }
  };

  /* The steps a customer sees, and the flight segments that belong to each. */
  var STEPS = [
    { key: "placed",     label: "Order placed",           segs: ["confirm"] },
    { key: "loading",    label: "Food being packed and loaded", segs: ["load"] },
    { key: "waiting",    label: "Go to your marker",      segs: ["wait"] },
    { key: "enroute",    label: "Flying to you",          segs: ["takeoff", "cruise"] },
    { key: "scanning",   label: "Finding your marker",    segs: ["descend", "scan"] },
    { key: "drop",       label: "Lowering your food",     segs: ["lower", "release"] },
    { key: "returning",  label: "Returning to the restaurant", segs: ["retract", "climb", "back", "land"] }
  ];
  var STEP_OF = {};
  STEPS.forEach(function (s, i) { s.segs.forEach(function (k) { STEP_OF[k] = i; }); });

  /* Lay out one delivery. The drone lives on the restaurant's pad: it is loaded there, waits for the
     customer to say they are at their marker, flies to them (hover, tether drop) and comes back to the
     same pad. The wait is "open" until they press: it is laid out at its longest, and pressing cuts it short. */
  function buildPlan(rest, drop, cfg) {
    var c = cfg || P.config, H = c.cruiseAltM, h = c.hoverAltM;
    var d = geo.dist(rest, drop);
    var list = [
      ["confirm", c.confirmSeconds], ["load", c.loadSeconds], ["wait", c.waitSeconds],
      ["takeoff", H / c.climbRate], ["cruise", d / c.cruiseSpeed],
      ["descend", (H - h) / c.descentRate], ["scan", c.scanSeconds],
      ["lower", h / c.tetherLowerRate], ["release", c.releaseSeconds], ["retract", h / c.tetherRetractRate],
      ["climb", (H - h) / c.climbRate], ["back", d / c.cruiseSpeed], ["land", H / c.descentRate]
    ];
    var t = 0, segs = list.map(function (s) {
      var seg = { k: s[0], t0: t, dur: Math.max(s[1], 0.001) };
      if (s[0] === "wait") seg.open = true;
      t += seg.dur;
      return seg;
    });
    return {
      rest: { lat: rest.lat, lng: rest.lng }, drop: { lat: drop.lat, lng: drop.lng },
      d: d, H: H, h: h, speed: c.cruiseSpeed, climb: c.climbRate, sink: c.descentRate,
      segs: segs, total: t
    };
  }

  function segOf(plan, key) {
    for (var i = 0; i < plan.segs.length; i++) if (plan.segs[i].k === key) return plan.segs[i];
    return null;
  }
  function relayout(plan) {
    var t = 0;
    plan.segs.forEach(function (s) { s.t0 = t; t += s.dur; });
    plan.total = t;
  }
  /* Seconds of an open wait still ahead at time t: the customer might press at any moment. */
  function pending(plan, t) {
    var w = segOf(plan, "wait");
    if (!w || !w.open) return 0;
    return t < w.t0 ? w.dur : Math.max(0, w.t0 + w.dur - t);
  }

  function startOf(plan, key) {
    for (var i = 0; i < plan.segs.length; i++) if (plan.segs[i].k === key) return plan.segs[i].t0;
    return plan.total;
  }

  /* Where everything is, t seconds after the order was placed. */
  function stateAt(plan, t) {
    var w = segOf(plan, "wait");
    if (w && w.open && t >= w.t0 + w.dur) return missedAt(plan, w);
    var done = t >= plan.total;
    t = Math.max(0, Math.min(t, plan.total));
    var seg = plan.segs[plan.segs.length - 1];
    for (var i = 0; i < plan.segs.length; i++) {
      if (t < plan.segs[i].t0 + plan.segs[i].dur) { seg = plan.segs[i]; break; }
    }
    var f = done ? 1 : Math.min(1, (t - seg.t0) / seg.dur);
    var R = plan.rest, C = plan.drop, H = plan.H, h = plan.h;
    var s = { pos: R, alt: 0, speed: 0, vspeed: 0, heading: geo.bearing(R, C), tether: 0, over: "restaurant" };

    switch (seg.k) {
      case "confirm":  break;
      case "load":     break;
      case "takeoff":  s.alt = H * f; s.vspeed = plan.climb; break;
      case "cruise":   s.pos = geo.lerp(R, C, f); s.alt = H; s.speed = plan.speed; s.over = "air"; break;
      case "descend":  s.pos = C; s.alt = H - (H - h) * f; s.vspeed = -plan.sink; s.over = "customer"; break;
      case "scan":     s.pos = C; s.alt = h; s.over = "customer"; break;
      case "lower":    s.pos = C; s.alt = h; s.tether = h * f; s.over = "customer"; break;
      case "release":  s.pos = C; s.alt = h; s.tether = h; s.over = "customer"; break;
      case "retract":  s.pos = C; s.alt = h; s.tether = h * (1 - f); s.over = "customer"; break;
      case "climb":    s.pos = C; s.alt = h + (H - h) * f; s.vspeed = plan.climb; s.over = "customer"; s.heading = geo.bearing(C, R); break;
      case "back":     s.pos = geo.lerp(C, R, f); s.alt = H; s.speed = plan.speed; s.over = "air"; s.heading = geo.bearing(C, R); break;
      case "land":     s.alt = H * (1 - f); s.vspeed = -plan.sink; s.heading = geo.bearing(C, R); break;
    }
    if (done) { s.alt = 0; s.vspeed = 0; s.speed = 0; }

    var tRelease = startOf(plan, "release"), tDelivered = startOf(plan, "retract");
    s.t = t;
    s.seg = done ? "done" : seg.k;
    s.segProgress = f;
    s.step = done ? STEPS.length : STEP_OF[seg.k];
    s.done = done;
    s.delivered = t >= tDelivered;                         // food released and the box is on its way back up
    s.boxAlt = Math.max(0, s.alt - s.tether);              // height of the delivery box above the ground
    var ahead = pending(plan, t);                          // counted from the moment the customer presses
    s.etaFood = Math.max(0, tRelease - t - ahead);         // seconds until the box opens on the marker
    s.etaHome = Math.max(0, plan.total - t - ahead);
    if (seg.k === "wait") { s.windowLeft = ahead; s.windowSeconds = seg.dur; }
    s.toRestaurant = geo.dist(s.pos, R);
    s.toCustomer = geo.dist(s.pos, C);

    s.markerLocked = ["lower", "release", "retract"].indexOf(seg.k) >= 0 && !done;
    s.scanning = seg.k === "scan" || seg.k === "descend";
    s.foodOnBoard = t >= startOf(plan, "takeoff") && t < tRelease;
    return s;
  }

  /* Nobody said "I'm at my marker" in time: the drone never left the pad. */
  function missedAt(plan, w) {
    var R = plan.rest, C = plan.drop;
    return {
      pos: R, alt: 0, speed: 0, vspeed: 0, heading: geo.bearing(R, C), tether: 0, over: "restaurant",
      t: w.t0 + w.dur, seg: "missed", segProgress: 1, step: STEP_OF.wait, done: true, missed: true, delivered: false,
      boxAlt: 0, etaFood: 0, etaHome: 0, toRestaurant: 0, toCustomer: geo.dist(R, C),
      markerLocked: false, scanning: false, foodOnBoard: false
    };
  }

  /* The customer pressed "I'm at my marker": the wait ends now and the drone takes off. */
  function confirmHere(order, now) {
    var w = segOf(order.plan, "wait"), t = simNow(order, now);
    if (!w || !w.open || t < w.t0 || t >= w.t0 + w.dur) return false;
    w.dur = Math.max(0.001, t - w.t0);
    w.open = false;
    order.hereAt = now || Date.now();
    relayout(order.plan);
    return true;
  }

  /* The ground track flown so far, for drawing on the map. */
  function flownPath(plan, st) {
    var pts = [plan.rest];
    if (st.t >= startOf(plan, "descend")) pts.push(plan.drop);
    pts.push(st.pos);
    return pts;
  }

  /* ---- the order's clock: real time, optionally sped up for demonstrations ---- */
  function simNow(order, now) {
    var c = order.clock, end = order.cancelledAt || now || Date.now();
    return c.sim + (end - c.real) / 1000 * c.speed;
  }
  function setSpeed(order, speed, now) {
    now = now || Date.now();
    order.clock = { sim: simNow(order, now), real: now, speed: speed };
    return order;
  }
  /* An order handed to the operator (order.live) is followed from the real drone; see live.js. */
  function orderState(order, now) {
    return order.live && P.live ? P.live.state(order) : stateAt(order.plan, simNow(order, now));
  }

  /* One word for lists and badges. */
  function status(order, now) {
    if (order.cancelledAt) return { key: "cancelled", label: "Cancelled", active: false };
    var st = orderState(order, now);
    if (st.missed) return { key: "missed", label: "Not received", active: false };
    if (st.done) return { key: "complete", label: "Delivered", active: false };
    if (st.delivered) return { key: "delivered", label: "Delivered, drone returning", active: true };
    return { key: "active", label: STEPS[st.step].label, active: true };
  }
  /* A customer may cancel, and get everything back, until the food is loaded. (Orders from before the
     hand-off window: until the drone takes off.) */
  function canCancel(order, now) {
    if (order.live && P.live) return P.live.canCancel(order);
    return !order.cancelledAt && simNow(order, now) < startOf(order.plan, segOf(order.plan, "wait") ? "wait" : "takeoff");
  }
  /* Flight time from take-off to the box on the marker. */
  function flightSeconds(plan) { return startOf(plan, "release") - startOf(plan, "takeoff"); }

  /* Orders saved before restaurants had their own drones were planned depot -> restaurant -> customer
     -> depot. Plan them again the new way; a finished one stays finished. */
  function upgrade(order) {
    if (order && order.plan && order.plan.depot) order.plan = buildPlan(order.plan.rest, order.plan.drop);
    return order;
  }

  P.geo = geo;
  P.sim = {
    STEPS: STEPS, buildPlan: buildPlan, startOf: startOf, stateAt: stateAt, flownPath: flownPath,
    simNow: simNow, setSpeed: setSpeed, orderState: orderState, status: status, canCancel: canCancel, upgrade: upgrade,
    confirmHere: confirmHere, flightSeconds: flightSeconds, pending: pending
  };
})();
