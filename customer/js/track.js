/* Payra customer site: the live tracking page (map, status, altitude-and-tether view).
   It reads one object, the drone state from Payra.sim.orderState(), about ten times a second. */
(function () {
  "use strict";
  var P = window.Payra, U = P.ui, SIM = P.sim, S = P.store, C = P.config;
  var esc = U.esc, icon = U.icon;

  var SPEEDS = [1, 5, 20];
  var PX = 4, GROUND = 200, DX = 190;          // side view: pixels per metre, y of the ground, x of the drone
  var HALF_FOV = Math.tan(C.cameraFovDeg / 2 * Math.PI / 180);
  function yOf(alt) { return GROUND - alt * PX; }

  /* What to tell the customer at each moment: [headline, detail]. */
  function words(order, st) {
    var r = order.rest.name, id = order.markerId, h = Math.round(st.hover || order.plan.h);
    switch (st.seg) {
      case "confirm":  return ["Order sent to " + r, "The kitchen has your order and is getting one of its drones ready."];
      case "load":     return ["Your food is being packed", "Staff at " + r + " are packing your order and locking it into the drone's delivery box."];
      case "wait":     return st.here ? ["Starting your drone", "It takes off from " + r + " in a moment."]
                         : ["Your food is ready: go to your marker", "Your drone is on " + r + "'s pad with your food. It takes off only when you press the button below, standing by marker " + id + "."];
      case "takeoff":  return ["Food on board", "Taking off from " + r + "."];
      case "cruise":   return ["On the way to you", U.dist(st.toCustomer) + " away."];
      case "descend":  return ["Arriving above you", "Coming down to " + h + " m over your drop spot."];
      case "scan":     return ["Looking for your marker", "Holding at " + h + " m and scanning for marker " + id + "."];
      case "lower":    return ["Lowering your food", "Marker " + id + " found. The box is " + st.boxAlt.toFixed(1) + " m above it."];
      case "release":  return ["Take your food", "The box is on your marker and open."];
      case "retract":  return ["Delivered", "The box is going back up, " + st.tether.toFixed(1) + " m of tether still out."];
      case "climb": case "back": case "land":
                       return ["Delivered", "Your drone is flying back to " + r + ", " + U.dist(st.toRestaurant) + " away."];
      default:         return ["Delivered", "Your drone is back on " + r + "'s pad."];
    }
  }
  var STAND_BACK = "Stand back from the marker. The bag releases when it lands. Don't reach for the box.";
  function caution(st) {
    if (st.seg === "wait" || st.seg === "descend" || st.seg === "scan" || st.seg === "lower") return STAND_BACK;
    if (st.seg === "release") return "Take your food, then step back. Do not hold the box or the tether.";
    if (st.seg === "retract") return "Keep clear while the box goes back up.";
    return "";
  }
  var ARRIVALS = {                              // by step key: see Payra.sim.STEPS
    enroute: "Food on board. Your drone is on its way.",
    scanning: "Your drone is above you, looking for your marker.",
    drop: "Marker found. Your food is coming down."
  };
  var RETURNING = SIM.STEPS.length - 1;

  /* The hexacopter (Hexarotor +) from the side and a little above, so all six rotors show; feet at y = 0. */
  /* m:ss for the countdown. */
  function mmss(sec) {
    var s = Math.max(0, Math.ceil(sec));
    return Math.floor(s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60);
  }

  /* The alert when the food is loaded: a chime and, if the customer allowed it, a browser notification.
     No vibration on the website; that comes with the mobile app. */
  var audio = null;
  function unlockAudio() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === "suspended") audio.resume();
    } catch (e) { audio = null; }
  }
  function chime() {
    unlockAudio();
    if (!audio) return;
    [0, 0.28, 0.56, 1.2, 1.48, 1.76].forEach(function (d, i) {
      var o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + d;
      o.type = "sine";
      o.frequency.value = i % 3 === 2 ? 1046.5 : 784;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
      o.connect(g); g.connect(audio.destination);
      o.start(t); o.stop(t + 0.26);
    });
  }
  function notify(order, title, body) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try {
      var n = new Notification(title, { body: body, tag: "payra-" + order.id, requireInteraction: true });
      n.onclick = function () { window.focus(); n.close(); };
    } catch (e) { /* phones show notifications only through an app or service worker */ }
  }

  function hexaSide() {
    var arms = "", stubs = "", rotors = "";
    [4, 5, 3, 0, 2, 1].forEach(function (k) {        // far to near
      var a = k * Math.PI / 3, x = (36 * Math.cos(a)).toFixed(1), y = -18 + 8 * Math.sin(a);
      arms += "M0 -18L" + x + " " + y.toFixed(1);
      stubs += "M" + x + " " + y.toFixed(1) + "v-3";
      rotors += '<ellipse class="rotor" cx="' + x + '" cy="' + (y - 4).toFixed(1) + '" rx="12.5" ry="2.4"/>';
    });
    return '<path class="leg" d="M-4 -12L-11 0M4 -12L11 0"/>' +
      '<path class="arm" d="' + arms + stubs + '"/>' +
      '<path class="body" d="M-11 -18L-5.5 -20.4H5.5L11 -18L5.5 -15.6H-5.5Z"/>' +
      '<rect class="body" x="-6" y="-17" width="12" height="6" rx="2"/>' + rotors;
  }

  function schematic() {
    return '<svg class="schem" viewBox="0 0 320 224" role="img" aria-label="Side view: height of the drone and of the delivery box">' +
      '<g class="guides">' +
        '<line x1="46" x2="312" y1="' + yOf(C.cruiseAltM) + '" y2="' + yOf(C.cruiseAltM) + '" class="g-dash"/>' +
        '<text x="40" y="' + (yOf(C.cruiseAltM) + 4) + '" text-anchor="end">' + C.cruiseAltM + ' m</text>' +
        '<line x1="46" x2="312" y1="' + yOf(C.hoverAltM) + '" y2="' + yOf(C.hoverAltM) + '" class="g-dash"/>' +
        '<text x="40" y="' + (yOf(C.hoverAltM) + 4) + '" text-anchor="end">' + C.hoverAltM + ' m</text>' +
        '<line x1="46" x2="312" y1="' + GROUND + '" y2="' + GROUND + '" class="g-ground"/>' +
        '<text x="40" y="' + (GROUND + 4) + '" text-anchor="end">0 m</text>' +
      "</g>" +
      '<polygon id="sCone" class="cone" points="0,0"/>' +
      '<g id="sPadMarker" transform="translate(' + DX + " " + GROUND + ')">' +
        '<rect x="-15" y="-4" width="30" height="4" class="tile"/><rect x="-11" y="-4" width="6" height="4" class="tile-k"/>' +
        '<rect x="-1" y="-4" width="4" height="4" class="tile-k"/><rect x="7" y="-4" width="5" height="4" class="tile-k"/></g>' +
      '<rect id="sPad" x="' + (DX - 24) + '" y="' + (GROUND - 3) + '" width="48" height="3" rx="1.5" class="pad"/>' +
      '<text id="sPadLabel" x="' + DX + '" y="' + (GROUND + 17) + '" text-anchor="middle" class="padlabel"></text>' +
      '<line id="sTether" class="tether" x1="' + DX + '" x2="' + DX + '" y1="0" y2="0"/>' +
      '<g id="sBox"><rect x="-8" y="-11" width="16" height="11" rx="2" class="box"/><path d="M-8 -7H8" class="box-band"/></g>' +
      '<g id="sDrone">' + hexaSide() + "</g>" +
      '<text id="sAlt" class="read" x="' + (DX + 54) + '" y="0"></text>' +
      '<text id="sBoxT" class="read sub" x="' + (DX + 16) + '" y="0"></text>' +
    "</svg>";
  }

  /* The hexacopter (Hexarotor +) seen from above: one rotor straight ahead, under the orange nose wedge. */
  function droneIcon() {
    var arms = "", rotors = "";
    for (var k = 0; k < 6; k++) {
      var a = 60 * k * Math.PI / 180, x = 24 + 16 * Math.sin(a), y = 24 - 16 * Math.cos(a);
      arms += "M24 24L" + x.toFixed(1) + " " + y.toFixed(1);
      rotors += '<circle class="dr-rotor" cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="5.6"/>';
    }
    return L.divIcon({
      className: "mk-drone", iconSize: [52, 52], iconAnchor: [26, 26],
      html: '<div class="dr-rot"><svg viewBox="0 0 48 48" aria-hidden="true"><path class="dr-arm" d="' + arms + '"/>' + rotors +
        '<circle class="dr-body" cx="24" cy="24" r="6.5"/><path class="dr-nose" d="M24 11.5l3.6 6.5h-7.2z"/></svg></div><span class="sr">Your drone</span>'
    });
  }

  /* Mounts the tracker for one order into <main>. Returns { unmount, actions }. */
  P.trackView = function (main, order, ctx) {
    var plan = order.plan, timer = 0, lastHead = "", lastStep = -1, lastSeg = "", first = true, map = null;
    main.className = "full";

    if (order.cancelledAt) {
      main.className = "wrap narrow";
      main.innerHTML =
        '<section class="empty-state"><div class="empty-art">' + icon("close") + "</div>" +
        "<h1>Order " + esc(order.id) + " was cancelled</h1>" +
        (order.paid
          ? "<p>It was cancelled before your food was loaded at " + esc(order.rest.name) + ". Your payment of " + U.money(order.total) + " is refunded in full.</p>"
          : "<p>It was cancelled before the drone took off from " + esc(order.rest.name) + ". Nothing was charged.</p>") +
        '<div class="row-actions"><a class="btn cta" href="#/home">Order something else</a><a class="btn" href="#/orders">All orders</a></div></section>';
      return { unmount: function () {} };
    }
    if (SIM.status(order).key === "missed") {
      main.className = "wrap narrow";
      main.innerHTML =
        '<section class="empty-state"><div class="empty-art">' + icon("clock") + "</div>" +
        "<h1>Order " + esc(order.id) + " was not received</h1>" +
        "<p>Nobody pressed \u201cI'm at my marker\u201d within " + Math.round(C.waitSeconds / 60) + " minutes, so the drone stayed on " +
          esc(order.rest.name) + "'s pad with your food.</p>" +
        '<ul class="lines-plain refund"><li><span>Food, refunded</span><span>' + U.money(order.subtotal) + "</span></li>" +
          "<li><span>Delivery fee, not refunded</span><span>" + U.money(order.fee) + "</span></li></ul>" +
        '<p class="dim">The delivery fee pays for the drone and its crew being ready for you, so it is kept.</p>' +
        '<div class="row-actions"><a class="btn cta" href="#/r/' + esc(order.rest.id) + '">Order again</a><a class="btn" href="#/orders">All orders</a></div></section>';
      return { unmount: function () {} };
    }

    var spot = C.dropSpots[order.drop.spot] || "Drop spot";
    var tool = function (act, ic, label) {
      return '<button type="button" class="iconbtn float" data-act="' + act + '" aria-label="' + label + '" title="' + label + '" aria-pressed="false">' + icon(ic) + "</button>";
    };
    main.innerHTML =
      '<div class="track">' +
        '<div class="track-map"><div id="tMap" aria-label="Map of your delivery"></div>' +
          '<div class="map-tools" role="group" aria-label="What the map shows">' +
            tool("view-route", "route", "Show the whole route") + tool("view-drop", "pin", "Zoom in on my drop spot") + tool("view-follow", "drone", "Follow the drone") +
          "</div>" +
          '<ul class="legend"><li><i class="lg lg-rest"></i>Restaurant and its drone pad</li><li><i class="lg lg-drop"></i>Your drop spot</li></ul>' +
        "</div>" +
        '<div class="track-panel">' +
          '<p class="eyebrow">Order ' + esc(order.id) + " &middot; " + esc(order.rest.name) + "</p>" +
          '<div aria-live="polite" aria-atomic="true"><h1 id="tHead" class="t-head"></h1></div>' +
          '<p id="tSub" class="t-sub"></p>' +
          '<div class="eta" id="tEtaBox"><span id="tEtaLabel"></span><b id="tEta"></b></div>' +
          '<p class="notice" id="tKeep" hidden>' + icon("alert") + "<span>Keep this page open. When your food is loaded, this page sounds an alert, and you have " +
            Math.round(C.waitSeconds / 60) + " minutes to reach your marker and press \u201cI'm at my marker\u201d.</span></p>" +
          '<section class="handoff" id="tHere" hidden>' +
            '<p class="handoff-time"><span>Time left</span><b id="tHereLeft"></b></p>' +
            '<div class="handoff-bar" aria-hidden="true"><i id="tHereBar"></i></div>' +
            '<button type="button" class="btn cta block" data-act="here" id="tHereBtn">' + icon("target") + "I'm at my marker</button>" +
            '<p class="fine">The drone takes off when you press, and lowers your food as soon as it finds your marker. If you don\'t press in time, it stays at ' +
              esc(order.rest.name) + ": we refund the food (" + U.money(order.subtotal) + "), not the delivery fee (" + U.money(order.fee) + ").</p>" +
          "</section>" +
          '<p class="notice warn" id="tCaution" hidden>' + icon("alert") + '<span></span></p>' +
          '<section class="card"><div class="card-head"><h2>Height and tether</h2>' +
            '<div class="seg seg-sm" role="group" aria-label="How to show the drone" id="tViewSeg" hidden>' +
              '<button type="button" data-act="hview" data-v="3d">3D</button><button type="button" data-act="hview" data-v="side">Side view</button></div></div>' +
            '<div class="t3d" id="t3d" role="img" aria-label="Your drone in 3D, above your marker as the box comes down. Drag to turn, scroll to zoom." hidden></div>' +
            schematic() +
            '<dl class="stats">' +
              '<div><dt>Altitude</dt><dd><b id="tAlt">0</b> m</dd></div>' +
              '<div><dt>Speed</dt><dd><b id="tSpd">0</b> km/h</dd></div>' +
              '<div><dt id="tDistL">To restaurant</dt><dd><b id="tDist">0</b> <span id="tDistU">m</span></dd></div>' +
              '<div><dt>Box height</dt><dd><b id="tBox">0</b> m</dd></div>' +
            "</dl></section>" +
          '<ol class="steps" id="tSteps">' + SIM.STEPS.map(function (s) {
            return '<li><span class="dot">' + icon("check") + "</span><span>" + esc(s.label) + "</span></li>";
          }).join("") + "</ol>" +
          '<section class="card"><h2>Your order</h2><ul class="lines-plain">' +
            order.items.map(function (it) {
              return "<li><span>" + it.qty + " &times; " + esc(it.name) + "</span><span>" + U.money(it.qty * it.price) + "</span></li>";
            }).join("") +
            "<li><span>Delivery</span><span>" + U.money(order.fee) + '</span></li><li class="total"><span>Total</span><span>' + U.money(order.total) + "</span></li></ul>" +
            '<p class="meta-line">' + icon("pin") + "<span>" + esc(spot) + (order.drop.storeys ? ", " + order.drop.storeys + "-storey building" : order.drop.floor ? ", floor " + esc(order.drop.floor) : "") +
              (order.drop.line ? " &middot; " + esc(order.drop.line) : "") + '<br><span class="coords">' + P.maps.formatCoords(order.drop) + "</span></span></p>" +
            '<p class="meta-line">' + icon("target") + "<span>Landing marker ID " + order.markerId + " (" + P.aruco.dict + ")</span></p>" +
          "</section>" +
          (order.live
            ? '<section class="demo"><div><b>Live from the drone</b><p>This page follows the real aircraft through the operations desk.</p></div></section>'
            : '<section class="demo"><div><b>Simulated flight</b><p>No drone is connected to this build yet. Speed the flight up to preview a whole delivery.</p></div>' +
              '<div class="seg" role="group" aria-label="Simulation speed">' + SPEEDS.map(function (v) {
                return '<button type="button" data-act="speed" data-v="' + v + '">' + v + "&times;</button>";
              }).join("") + "</div></section>") +
          '<div id="tCancel" class="cancel-row" hidden><button type="button" class="btn danger sm" data-act="cancel-order">Cancel order</button>' +
            "<span>Possible until your food is loaded, with everything refunded.</span></div>" +
          '<div id="tAfter" class="row-actions" hidden><a class="btn cta" href="#/r/' + esc(order.rest.id) + '">Order again</a><a class="btn" href="#/orders">All orders</a></div>' +
        "</div>" +
      "</div>";

    var $ = function (id) { return document.getElementById(id); };
    var el = {
      head: $("tHead"), sub: $("tSub"), etaBox: $("tEtaBox"), etaL: $("tEtaLabel"), eta: $("tEta"),
      caution: $("tCaution"), steps: $("tSteps").children, alt: $("tAlt"), spd: $("tSpd"), distL: $("tDistL"), dist: $("tDist"), distU: $("tDistU"),
      box: $("tBox"), cancel: $("tCancel"), after: $("tAfter"), keep: $("tKeep"),
      here: $("tHere"), hereLeft: $("tHereLeft"), hereBar: $("tHereBar"), hereBtn: $("tHereBtn"),
      sDrone: $("sDrone"), sBox: $("sBox"), sTether: $("sTether"), sCone: $("sCone"), sPad: $("sPad"),
      sPadMarker: $("sPadMarker"), sPadLabel: $("sPadLabel"), sAlt: $("sAlt"), sBoxT: $("sBoxT")
    };

    /* ---- the drone in 3D: the team's Gazebo model, with this customer's own marker on the ground ---- */
    var VIEW_KEY = "payra.trackView", hview = "3d", v3 = null, schem = main.querySelector(".schem");
    try { hview = localStorage.getItem(VIEW_KEY) || "3d"; } catch (e) { /* private mode */ }
    function applyView() {
      var three = !!(v3 && v3.ok) && hview === "3d";
      $("t3d").hidden = !three;
      schem.style.display = three ? "none" : "";
      main.querySelectorAll('[data-act="hview"]').forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.v === hview)); });
    }
    if (P.drone3d) {
      var bg = getComputedStyle($("t3d").parentNode).backgroundColor;
      v3 = P.drone3d.create($("t3d"), { pad: "aruco:" + order.markerId, light: document.documentElement.getAttribute("data-theme") !== "dark", fog: bg, touch: false });
      if (v3) v3.ready.then(function (ok) { if (ok) { $("tViewSeg").hidden = false; applyView(); update(); } }, function () { v3 = null; });
    }
    function paint3d(st) {
      if (!v3 || !v3.ok || $("t3d").hidden) return;
      var flying = st.alt > 0.05 || st.vspeed > 0 || st.tether > 0.01 || /^(scan|lower|release|retract)$/.test(st.seg);
      var hd = st.heading * Math.PI / 180, cl = Math.cos(plan.drop.lat * Math.PI / 180);
      v3.set({ alt: st.alt, heading: st.heading, roll: 0, pitch: -Math.min(12, st.speed * 1.1), armed: flying, throttle: 46,
               tether: st.tether, vn: st.speed * Math.cos(hd), ve: st.speed * Math.sin(hd), vd: -st.vspeed,
               n: (st.pos.lat - plan.drop.lat) * 111195, e: (st.pos.lng - plan.drop.lng) * 111195 * cl });
    }

    /* ---- map ---- */
    var M = P.maps, ll = function (p) { return [p.lat, p.lng]; };
    var route = L.latLngBounds([ll(plan.rest), ll(plan.drop)]);
    var calm = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    map = M.create("tMap", "tracker", "street");
    map.fitBounds(route, { padding: [56, 56], maxZoom: 18, animate: false });      // a view must exist before markers are added
    var planned = L.polyline([ll(plan.rest), ll(plan.drop)],
      { className: "path-plan", weight: 3, dashArray: "2 9", lineCap: "round", interactive: false }).addTo(map);
    var flown = L.polyline([], { className: "path-flown", weight: 5, lineCap: "round", interactive: false }).addTo(map);
    L.marker(ll(plan.rest), { icon: M.placeIcon("rest", "store", order.rest.name), keyboard: false }).addTo(map).bindTooltip(order.rest.name);
    M.viewRing(ll(plan.drop)).addTo(map);
    L.marker(ll(plan.drop), { icon: M.dropIcon(), keyboard: false }).addTo(map).bindTooltip("Your marker");
    var drone = L.marker(ll(plan.rest), { icon: droneIcon(), keyboard: false, zIndexOffset: 1000, interactive: false }).addTo(map);
    var rot = drone.getElement().querySelector(".dr-rot");

    /* What the map shows. Until the customer picks a view or drags the map, the page decides: the whole
       route in flight, a close-up of the drop spot while the drone is above it. */
    var view = "route", auto = true;
    function show(which, animate) {
      view = which;
      var opts = { animate: animate && !calm };
      if (which === "route") map.fitBounds(route, { padding: [56, 56], maxZoom: 18, animate: opts.animate });
      else if (which === "drop") map.setView(ll(plan.drop), 20, opts);
      else if (which === "follow") map.setView(drone.getLatLng(), Math.max(map.getZoom(), 18), opts);
      main.querySelectorAll(".map-tools button").forEach(function (b) {
        b.setAttribute("aria-pressed", String(b.dataset.act === "view-" + view));
      });
    }
    map.on("dragstart", function () { auto = false; show("free", false); });
    show("route", false);

    function paintSpeed() {
      main.querySelectorAll('[data-act="speed"]').forEach(function (b) {
        b.setAttribute("aria-pressed", String(Number(b.dataset.v) === order.clock.speed));
      });
    }
    paintSpeed();

    var title = document.title;
    main.addEventListener("pointerdown", unlockAudio);     // browsers play sound only after a touch or click

    function update() {
      var st = SIM.orderState(order), w = words(order, st);
      if (st.missed) { stop(); if (!first) ctx.reload(); return st; }    // shows the "not received" page

      /* the hand-off: the food is loaded and the drone waits on the pad for the customer */
      var waiting = st.seg === "wait";
      if (waiting) {
        var left = st.windowLeft != null ? st.windowLeft : C.waitSeconds;
        el.hereLeft.textContent = st.here ? "Now" : mmss(left);
        el.hereBar.style.width = (100 * left / (st.windowSeconds || C.waitSeconds)).toFixed(1) + "%";
        el.here.classList.toggle("late", left < 60);
        el.hereBtn.disabled = !!st.here || sending;
        document.title = (st.here ? "Starting" : mmss(left)) + " \u00b7 Go to your marker";
      } else if (lastSeg === "wait") document.title = title;

      /* words */
      if (w[0] !== lastHead) { el.head.textContent = w[0]; lastHead = w[0]; }
      el.sub.textContent = w[1];
      el.etaBox.hidden = st.done || waiting;
      if (st.done || waiting) { /* nothing to count down to here */ }
      else if (st.seg === "confirm" || st.seg === "load") { el.etaL.textContent = "Food loaded in about"; el.eta.textContent = U.dur(Math.max(0, st.etaFood - SIM.flightSeconds(plan))); }
      else if (st.delivered) { el.etaL.textContent = "Drone back at the restaurant in"; el.eta.textContent = U.dur(st.etaHome); }
      else if (st.etaFood <= 0) { el.etaL.textContent = "On your marker"; el.eta.textContent = "Now"; }
      else { el.etaL.textContent = "Food at your marker in"; el.eta.textContent = U.dur(st.etaFood); }

      if (st.seg !== lastSeg) {
        var c = caution(st);
        el.caution.hidden = !c;
        el.caution.lastElementChild.textContent = c;
        el.cancel.hidden = !SIM.canCancel(order);
        el.keep.hidden = !(st.seg === "confirm" || st.seg === "load");
        el.here.hidden = !waiting;
        if (waiting && !first && lastSeg !== "wait") {
          chime();
          U.toast("Your food is loaded. Go to your marker and press \u201cI'm at my marker\u201d.", "warn");
          notify(order, "Payra: go to your marker", "Your food from " + order.rest.name + " is loaded. You have " +
                 Math.round(C.waitSeconds / 60) + " minutes to reach your marker and press \u201cI'm at my marker\u201d.");
        }
        el.after.hidden = !st.done;
        el.sDrone.classList.toggle("flying", st.alt > 0 || st.vspeed > 0);
        rot.parentNode.classList.toggle("air", st.seg !== "confirm" && st.seg !== "load" && st.seg !== "wait" && !st.done);
        lastSeg = st.seg;
        if (auto) {
          var want = st.over === "customer" && st.seg !== "climb3" ? "drop" : "route";
          if (want !== view) show(want, !first);
        }
      }
      if (st.step !== lastStep) {
        for (var i = 0; i < el.steps.length; i++) {
          var isNow = i === st.step;
          el.steps[i].className = i < st.step ? "done" : isNow ? "now" : "todo";
          if (isNow) el.steps[i].setAttribute("aria-current", "step"); else el.steps[i].removeAttribute("aria-current");
        }
        var key = SIM.STEPS[st.step] && SIM.STEPS[st.step].key;
        if (!first && ARRIVALS[key]) U.toast(ARRIVALS[key]);
        if (!first && st.step === RETURNING && lastStep === RETURNING - 1) U.toast("Food released. Enjoy your meal.", "ok");
        lastStep = st.step;
      }

      /* numbers */
      el.alt.textContent = st.alt.toFixed(0);
      el.spd.textContent = (st.speed * 3.6).toFixed(0);
      var leg = st.step < RETURNING ? ["To you", st.toCustomer] : ["To restaurant", st.toRestaurant];
      var far = U.dist(leg[1]).split(" ");
      el.distL.textContent = leg[0];
      el.dist.textContent = far[0]; el.distU.textContent = far[1];
      el.box.textContent = st.boxAlt.toFixed(1);

      /* side view */
      var yRef = yOf(st.alt), yBox = yOf(st.boxAlt), out = st.tether > 0.05;
      el.sDrone.setAttribute("transform", "translate(" + DX + " " + yRef + ")");
      el.sBox.setAttribute("transform", "translate(" + DX + " " + yBox + ")");
      el.sTether.setAttribute("y1", yRef - 12); el.sTether.setAttribute("y2", yBox - 11);
      el.sTether.style.display = out ? "" : "none";
      /* the camera sits under the box, so what it sees narrows as the box comes down */
      var cone = (st.scanning || st.markerLocked) && st.boxAlt > 0.4;
      el.sCone.style.display = cone ? "" : "none";
      if (cone) {
        var half = st.boxAlt * HALF_FOV * PX;
        el.sCone.setAttribute("points", DX + "," + yBox + " " + (DX - half).toFixed(1) + "," + GROUND + " " + (DX + half).toFixed(1) + "," + GROUND);
        el.sCone.setAttribute("class", "cone " + (st.markerLocked ? "lock" : "scan"));
      }
      var overCustomer = st.over === "customer", onPad = st.over === "restaurant";
      el.sPadMarker.style.display = overCustomer ? "" : "none";
      el.sPad.style.display = onPad ? "" : "none";
      el.sPadLabel.textContent = overCustomer ? "Your marker" : onPad ? "Restaurant pad" : "";
      el.sAlt.setAttribute("y", yRef - 13); el.sAlt.textContent = st.alt.toFixed(1) + " m";
      el.sBoxT.style.display = out ? "" : "none";
      if (out) { el.sBoxT.setAttribute("y", Math.min(yBox - 2, GROUND - 8)); el.sBoxT.textContent = st.boxAlt < 0.05 ? "on the marker" : "box " + st.boxAlt.toFixed(1) + " m"; }

      paint3d(st);

      /* map */
      drone.setLatLng(ll(st.pos));
      rot.style.transform = "rotate(" + st.heading.toFixed(1) + "deg)";
      flown.setLatLngs(SIM.flownPath(plan, st).map(ll));
      if (view === "follow") map.panTo(ll(st.pos), { animate: false });

      first = false;
      return st;
    }

    /* A plain timer, not requestAnimationFrame: ten updates a second is all the page needs, and it keeps
       ticking (slowly) in a background tab, so arrival messages are waiting when the customer comes back. */
    function stop() { if (timer) clearInterval(timer); timer = 0; }
    var sending = false;
    if (!update().done) timer = setInterval(function () { if (update().done) stop(); }, 100);

    return {
      unmount: function () { stop(); document.title = title; main.removeEventListener("pointerdown", unlockAudio); if (map) { map.remove(); map = null; } if (v3) { v3.dispose(); v3 = null; } },
      actions: {
        hview: function (btn) {
          hview = btn.dataset.v;
          try { localStorage.setItem(VIEW_KEY, hview); } catch (e) { /* private mode */ }
          applyView(); update();
        },
        "view-route": function () { auto = false; show("route", true); },
        "view-drop": function () { auto = false; show("drop", true); },
        "view-follow": function () { auto = false; show("follow", true); },
        speed: function (btn) {
          SIM.setSpeed(order, Number(btn.dataset.v));
          S.saveOrder(order);
          paintSpeed();
        },
        here: function () {
          U.ask({ title: "Are you at your marker?", body: "The drone takes off from " + order.rest.name + " now and lowers your food when it finds marker " +
                  order.markerId + ". " + STAND_BACK, yes: "Yes, send the drone", no: "Not yet" }).then(function (yes) {
            if (!yes) return;
            if (!order.live) {
              if (SIM.confirmHere(order)) { S.saveOrder(order); update(); }
              else U.toast("The " + Math.round(C.waitSeconds / 60) + " minutes are over.", "warn");
              return;
            }
            sending = true; update();
            P.live.here(order).then(function (r) {
              sending = false;
              if (!r.ok) U.toast(r.error, "warn");
              update();
            });
          });
        },
        "cancel-order": function () {
          U.ask({ title: "Cancel this order?", body: order.rest.name + " will be told to stop, its drone stays on the pad" + (order.paid ? ", and you get " + U.money(order.total) + " back." : "."),
                  yes: "Cancel order", no: "Keep order", danger: true }).then(function (yes) {
            if (!yes || !SIM.canCancel(order)) { if (yes) U.toast("Too late to cancel: your food is already loaded.", "warn"); return; }
            var done = function () { order.cancelledAt = Date.now(); S.saveOrder(order); ctx.reload(); };
            if (!order.live) return done();
            P.live.cancel(order).then(function (ok) {            // the operator's desk has the last word
              if (ok) done(); else U.toast("Too late to cancel: your food is already loaded.", "warn");
            });
          });
        }
      }
    };
  };
})();
