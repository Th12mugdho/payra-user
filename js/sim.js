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
    { key: "pickup",     label: "Flying to the restaurant", segs: ["takeoff1", "cruise1", "land1"] },
    { key: "loading",    label: "Food being loaded",      segs: ["load"] },
    { key: "enroute",    label: "Flying to you",          segs: ["takeoff2", "cruise2"] },
    { key: "scanning",   label: "Finding your marker",    segs: ["descend", "scan"] },
    { key: "drop",       label: "Lowering your food",     segs: ["lower", "release"] },
    { key: "returning",  label: "Returning to the depot", segs: ["retract", "climb3", "cruise3", "land3"] }
  ];
  var STEP_OF = {};
  STEPS.forEach(function (s, i) { s.segs.forEach(function (k) { STEP_OF[k] = i; }); });

  /* Lay out one delivery: depot -> restaurant (land, load) -> customer (hover, tether drop) -> depot. */
  function buildPlan(depot, rest, drop, cfg) {
    var c = cfg || P.config, H = c.cruiseAltM, h = c.hoverAltM;
    var d1 = geo.dist(depot, rest), d2 = geo.dist(rest, drop), d3 = geo.dist(drop, depot);
    var list = [
      ["confirm", c.confirmSeconds],
      ["takeoff1", H / c.climbRate], ["cruise1", d1 / c.cruiseSpeed], ["land1", H / c.descentRate],
      ["load", c.loadSeconds],
      ["takeoff2", H / c.climbRate], ["cruise2", d2 / c.cruiseSpeed],
      ["descend", (H - h) / c.descentRate], ["scan", c.scanSeconds],
      ["lower", h / c.tetherLowerRate], ["release", c.releaseSeconds], ["retract", h / c.tetherRetractRate],
      ["climb3", (H - h) / c.climbRate], ["cruise3", d3 / c.cruiseSpeed], ["land3", H / c.descentRate]
    ];
    var t = 0, segs = list.map(function (s) {
      var seg = { k: s[0], t0: t, dur: Math.max(s[1], 0.001) };
      t += seg.dur;
      return seg;
    });
    return {
      depot: { lat: depot.lat, lng: depot.lng }, rest: { lat: rest.lat, lng: rest.lng }, drop: { lat: drop.lat, lng: drop.lng },
      d1: d1, d2: d2, d3: d3, H: H, h: h, speed: c.cruiseSpeed, climb: c.climbRate, sink: c.descentRate,
      segs: segs, total: t
    };
  }

  function startOf(plan, key) {
    for (var i = 0; i < plan.segs.length; i++) if (plan.segs[i].k === key) return plan.segs[i].t0;
    return plan.total;
  }

  /* Where everything is, t seconds after the order was placed. */
  function stateAt(plan, t) {
    var done = t >= plan.total;
    t = Math.max(0, Math.min(t, plan.total));
    var seg = plan.segs[plan.segs.length - 1];
    for (var i = 0; i < plan.segs.length; i++) {
      if (t < plan.segs[i].t0 + plan.segs[i].dur) { seg = plan.segs[i]; break; }
    }
    var f = done ? 1 : Math.min(1, (t - seg.t0) / seg.dur);
    var D = plan.depot, R = plan.rest, C = plan.drop, H = plan.H, h = plan.h;
    var s = { pos: D, alt: 0, speed: 0, vspeed: 0, heading: geo.bearing(D, R), tether: 0, over: "depot" };

    switch (seg.k) {
      case "confirm":  break;
      case "takeoff1": s.alt = H * f; s.vspeed = plan.climb; break;
      case "cruise1":  s.pos = geo.lerp(D, R, f); s.alt = H; s.speed = plan.speed; s.over = "air"; break;
      case "land1":    s.pos = R; s.alt = H * (1 - f); s.vspeed = -plan.sink; s.over = "restaurant"; break;
      case "load":     s.pos = R; s.over = "restaurant"; s.heading = geo.bearing(R, C); break;
      case "takeoff2": s.pos = R; s.alt = H * f; s.vspeed = plan.climb; s.over = "restaurant"; s.heading = geo.bearing(R, C); break;
      case "cruise2":  s.pos = geo.lerp(R, C, f); s.alt = H; s.speed = plan.speed; s.over = "air"; s.heading = geo.bearing(R, C); break;
      case "descend":  s.pos = C; s.alt = H - (H - h) * f; s.vspeed = -plan.sink; s.over = "customer"; s.heading = geo.bearing(R, C); break;
      case "scan":     s.pos = C; s.alt = h; s.over = "customer"; s.heading = geo.bearing(R, C); break;
      case "lower":    s.pos = C; s.alt = h; s.tether = h * f; s.over = "customer"; s.heading = geo.bearing(R, C); break;
      case "release":  s.pos = C; s.alt = h; s.tether = h; s.over = "customer"; s.heading = geo.bearing(R, C); break;
      case "retract":  s.pos = C; s.alt = h; s.tether = h * (1 - f); s.over = "customer"; s.heading = geo.bearing(R, C); break;
      case "climb3":   s.pos = C; s.alt = h + (H - h) * f; s.vspeed = plan.climb; s.over = "customer"; s.heading = geo.bearing(C, D); break;
      case "cruise3":  s.pos = geo.lerp(C, D, f); s.alt = H; s.speed = plan.speed; s.over = "air"; s.heading = geo.bearing(C, D); break;
      case "land3":    s.alt = H * (1 - f); s.vspeed = -plan.sink; s.heading = geo.bearing(C, D); break;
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
    s.etaFood = Math.max(0, tRelease - t);                 // seconds until the box opens on the marker
    s.etaHome = Math.max(0, plan.total - t);
    s.toRestaurant = geo.dist(s.pos, R);
    s.toCustomer = geo.dist(s.pos, C);
    s.toDepot = geo.dist(s.pos, D);
    s.markerLocked = ["lower", "release", "retract"].indexOf(seg.k) >= 0 && !done;
    s.scanning = seg.k === "scan" || seg.k === "descend";
    s.foodOnBoard = t >= startOf(plan, "takeoff2") && t < tRelease;
    return s;
  }

  /* The ground track flown so far, for drawing on the map. */
  function flownPath(plan, st) {
    var pts = [plan.depot];
    if (st.t >= startOf(plan, "land1")) pts.push(plan.rest);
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
  function orderState(order, now) { return stateAt(order.plan, simNow(order, now)); }

  /* One word for lists and badges. */
  function status(order, now) {
    if (order.cancelledAt) return { key: "cancelled", label: "Cancelled", active: false };
    var st = orderState(order, now);
    if (st.done) return { key: "complete", label: "Delivered", active: false };
    if (st.delivered) return { key: "delivered", label: "Delivered, drone returning", active: true };
    return { key: "active", label: STEPS[st.step].label, active: true };
  }
  /* A customer may cancel until the food is on the drone. */
  function canCancel(order, now) {
    return !order.cancelledAt && simNow(order, now) < startOf(order.plan, "load");
  }

  P.geo = geo;
  P.sim = {
    STEPS: STEPS, buildPlan: buildPlan, startOf: startOf, stateAt: stateAt, flownPath: flownPath,
    simNow: simNow, setSpeed: setSpeed, orderState: orderState, status: status, canCancel: canCancel
  };
})();
