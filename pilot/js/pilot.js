/* Payra pilot station. Everything it knows arrives over one WebSocket from operator/payra_bridge.py,
   and everything it does is a small JSON command sent back. The bridge talks to the drone, either
   directly or through Mission Planner; this page never touches MAVLink itself.

   What can fly: only the operator who holds control (Take control). Hover, Land and Return work for
   any signed-in operator, because stopping must never wait for a hand-over. */
(function () {
  "use strict";
  var P = window.Payra, I = P.instruments, C = P.config || {};
  var $ = function (id) { return document.getElementById(id); };
  var RAD = Math.PI / 180, M = 111195, MAX_ALT = 61;

  /* ------------------------------------------------------------------ settings, kept in this browser */
  var SKEY = "payra.pilot.settings.v1", PKEY = "payra.pilot.places.v1";
  function read(key, fallback) { try { var v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; } }
  function write(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* private mode: lasts this visit */ } }
  var wide = window.innerWidth > 1100;
  var settings = Object.assign({ name: "", takeoff: 20, video: "none", videoUrl: "", twinUrl: "", fov: 66, trail: true, area: true,
                                 showVideo: wide, showTwin: wide, layer: "sat" }, read(SKEY, {}));

  /* ------------------------------------------------------------------ state */
  var X = {
    ws: null, wsPort: 8765, retry: 1000, served: location.protocol.indexOf("http") === 0,
    key: null, operator: false, wantControl: false, you: null, hello: null,
    s: {}, flight: null, orders: [], msgs: [], unread: 0,
    follow: false, fc: false, keys: {}, nudgeTimer: 0, goto: null, centred: false, lastToast: {}
  };
  try { X.key = sessionStorage.getItem("payra.operatorKey"); } catch (e) { /* none */ }

  /* ------------------------------------------------------------------ small helpers */
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function icon(id) { return '<svg class="i"><use href="#i-' + id + '"/></svg>'; }
  function num(v, d) { return v == null || isNaN(v) ? "—" : Number(v).toFixed(d); }
  function dist(a, b) { return Math.hypot((b.lat - a.lat) * M, (b.lon - a.lon) * M * Math.cos(a.lat * RAD)); }
  function bearing(a, b) { return (Math.atan2((b.lon - a.lon) * Math.cos(a.lat * RAD), b.lat - a.lat) / RAD + 360) % 360; }
  function km(m) { return m >= 1000 ? (m / 1000).toFixed(1) + " km" : Math.round(m) + " m"; }
  function clock(t) { return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }

  function toast(text, kind) {
    var now = Date.now();
    if (X.lastToast[text] && now - X.lastToast[text] < 3000) return;
    X.lastToast[text] = now;
    var box = $("toasts"), t = document.createElement("div");
    t.className = "toast" + (kind ? " " + kind : "");
    t.textContent = text;
    box.appendChild(t);
    while (box.children.length > 4) box.firstChild.remove();
    setTimeout(function () { t.classList.add("out"); }, 4200);
    setTimeout(function () { t.remove(); }, 4700);
  }
  /* a yes/no question in a real dialog: keyboard-trapped, Esc says no */
  function ask(title, body, yes, danger) {
    return new Promise(function (resolve) {
      var d = document.createElement("dialog");
      d.className = "modal";
      d.innerHTML = '<form method="dialog"><h2>' + esc(title) + "</h2><p>" + esc(body) + '</p><div class="modal-actions">' +
        '<button type="button" class="btn ghost" value="no">Cancel</button><button type="button" class="btn ' + (danger ? "danger" : "primary") + '" value="yes">' + esc(yes || "OK") + "</button></div></form>";
      document.body.appendChild(d);
      var done = function (v) { if (d.open) d.close(); d.remove(); resolve(v); };
      d.addEventListener("click", function (e) { var b = e.target.closest("button[value]"); if (b) done(b.value === "yes"); });
      d.addEventListener("cancel", function (e) { e.preventDefault(); done(false); });
      d.showModal();
    });
  }
  function askText(title, label, value) {
    return new Promise(function (resolve) {
      var d = document.createElement("dialog");
      d.className = "modal";
      d.innerHTML = '<form method="dialog"><h2>' + esc(title) + '</h2><label class="field">' + esc(label) + '<input type="text" maxlength="40" value="' + esc(value || "") + '"></label>' +
        '<div class="modal-actions"><button type="button" class="btn ghost" value="no">Cancel</button><button type="submit" class="btn primary" value="yes">Save</button></div></form>';
      document.body.appendChild(d);
      var input = d.querySelector("input");
      var done = function (v) { if (d.open) d.close(); d.remove(); resolve(v); };
      d.querySelector("form").addEventListener("submit", function (e) { e.preventDefault(); done(input.value.trim() || null); });
      d.addEventListener("click", function (e) { var b = e.target.closest("button[value=no]"); if (b) done(null); });
      d.addEventListener("cancel", function (e) { e.preventDefault(); done(null); });
      d.showModal();
      input.select();
    });
  }

  /* ------------------------------------------------------------------ facts */
  var s = function () { return X.s; };
  function linked() { var t = X.s; return t.hb_age != null && t.hb_age < 3 && t.link && t.link.state === "connected"; }
  function mine() { return !!(X.s.control && X.s.control.id === X.you); }
  function controlFree() { return !X.s.control; }
  function ardupilot() { return X.s.autopilot === "ArduPilot"; }
  // the winch: an RC channel on ArduPilot, or the Gazebo winch when a simulator twin offers to drive it
  function winchable() { var tw = X.s.twin; return ardupilot() || !!(tw && tw.controls && tw.controls.indexOf("winch") >= 0); }
  function canFly() { return X.operator && mine() && linked(); }
  function canStop() { return X.operator && linked() && X.s.flying; }
  function dronePt() { return X.s.lat == null ? null : { lat: X.s.lat, lon: X.s.lon }; }
  function homePt() { return X.s.home_lat == null ? null : { lat: X.s.home_lat, lon: X.s.home_lon, amsl: X.s.alt_amsl != null && X.s.alt_m != null ? X.s.alt_amsl - X.s.alt_m : null }; }
  // the drone's pad at its restaurant: where the bridge first saw it on the ground (every restaurant keeps its own drones)
  function padPt() { var d = X.s.pad; return d && d.lat != null ? { lat: d.lat, lon: d.lon } : null; }
  function send(cmd) {
    if (X.ws && X.ws.readyState === 1) { X.ws.send(JSON.stringify(cmd)); return true; }
    toast("The bridge isn't connected.", "bad");
    return false;
  }

  /* ------------------------------------------------------------------ the bridge */
  function connect() {
    var host = location.hostname || "127.0.0.1";
    var ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + host + ":" + X.wsPort);
    X.ws = ws;
    ws.onopen = function () { X.retry = 1000; if (X.key) ws.send(JSON.stringify({ cmd: "auth", token: X.key })); paintAll(); };
    ws.onmessage = function (e) { var m; try { m = JSON.parse(e.data); } catch (err) { return; } if (m && on[m.type]) on[m.type](m); };
    ws.onclose = function () {
      X.operator = false; X.s = {}; stopNudge(); paintAll();
      setTimeout(connect, X.retry);
      X.retry = Math.min(8000, X.retry * 1.6);
    };
    ws.onerror = function () { ws.close(); };
  }
  var on = {
    hello: function (m) { X.hello = m; X.you = m.you; },
    auth: function (m) {
      X.operator = !!m.ok;
      if (m.ok) {
        try { sessionStorage.setItem("payra.operatorKey", X.key); } catch (e) { /* this page only */ }
        if ($("keyDlg").open) $("keyDlg").close();
        if (X.wantControl) { X.wantControl = false; takeControl(false); }
      } else if (m.attempt) {
        X.key = null;
        try { sessionStorage.removeItem("payra.operatorKey"); } catch (e) { /* nothing stored */ }
        $("keyErr").textContent = "That isn't the operator key." + (m.left > 0 ? " " + m.left + " more tries before the bridge hangs up." : "");
        if (!$("keyDlg").open) $("keyDlg").showModal();
      }
      paintAll();
    },
    state: function (m) {
      var was = X.s;
      X.s = m;
      if (was.control && was.control.id === X.you && !mine()) { stopNudge(); setFc(false); toast((m.control ? m.control.name + " took control." : "You no longer have control."), "warn"); }
      if (C.testBuild && P.restaurantOnPad && m.pad && m.pad.lat != null && X.padSet !== m.pad.lat + "," + m.pad.lon) {
        X.padSet = m.pad.lat + "," + m.pad.lon;
        P.restaurantOnPad({ lat: m.pad.lat, lng: m.pad.lon });   // test build: the nearest sample restaurant is the drone's own
      }
      schedule();
    },
    flight: function (m) {
      var prev = X.flight;
      X.flight = m;
      planner.onFlight(m);
      if (prev && prev.state !== m.state && m.leg === "plan") {
        if (m.state === "ready") toast(m.message, "ok");
        if (m.state === "error") toast(m.message, "bad");
        if (m.state === "complete") toast("Mission complete.", "ok");
      }
      paintOnboard(); schedule();
    },
    orders: function (m) { X.orders = m.orders || []; },
    alert: function (m) { toast("Anti-theft alert: tether pulled. See the operations console.", "bad"); },
    plan: function (m) { if (!m.for || m.for === X.you) planner.onDownload(m); },
    plan_rejected: function (m) { (m.errors || []).slice(0, 3).forEach(function (e) { toast(e, "bad"); }); },
    text: function (m) {
      X.msgs.unshift({ t: (m.t || Date.now() / 1000) * 1000, level: m.level || "info", text: m.text });
      X.msgs.length = Math.min(X.msgs.length, 200);
      if ($("msgs").hidden) X.unread++;
      paintMsgs();
      if (m.level === "warn" || m.level === "critical") toast(m.text, m.level === "critical" ? "bad" : "warn");
    }
  };

  /* draw at most once a frame, however fast telemetry arrives */
  var pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    var run = function () { if (pending) { pending = false; paintAll(); } };
    requestAnimationFrame(run);
    setTimeout(run, 120);                                   // browsers pause animation frames in background tabs
  }

  /* ------------------------------------------------------------------ top bar */
  var FIX = { 0: "No GPS", 1: "No fix", 2: "2D", 3: "3D", 4: "DGPS", 5: "RTK float", 6: "RTK" };
  var VIA = { mp: "via Mission Planner", tcp: "TCP", udp: "UDP", serial: "radio / USB" };
  // Painting runs with every telemetry message. Rewriting a control's insides each time would swap the
  // element under a press that is in progress and swallow the click, so markup is only written when it changes.
  function html(e, s) { if (e._html !== s) { e._html = s; e.innerHTML = s; } }
  function setInd(id, cls, value, level, extra) {
    var e = $(id);
    e.className = "ind" + (cls ? " " + cls : "");
    html(e.querySelector("b"), esc(value) + (extra ? "<em> · " + esc(extra) + "</em>" : ""));     // the extra part folds away on narrow screens
    var bars = e.querySelectorAll(".bars i");
    for (var i = 0; i < bars.length; i++) bars[i].className = i < level ? "on" : "";
  }
  function banner() {
    var t = X.s, f = X.flight;
    if (!X.served) return ["bad", "Open this page through the bridge: http://localhost:8080/pilot/"];
    if (!X.ws || X.ws.readyState !== 1) return ["bad", "Bridge offline. Is payra_bridge.py running?"];
    if (!linked()) return t.hb_age != null ? ["bad", "Lost contact with the drone"] : ["warn", "Looking for the drone…"];
    if (t.battery_pct != null && t.battery_pct < 30 && t.flying) return ["bad", "Battery " + t.battery_pct + "%. Bring it home now"];
    if ((t.gps_fix || 0) < 3) return ["warn", "Waiting for GPS · " + (t.satellites || 0) + " satellites"];
    if (t.prearm && !t.armed) return ["warn", t.prearm];
    if (f && ["uploading", "verifying", "starting"].indexOf(f.state) >= 0) return ["info", f.message];
    if (t.flying) {
      var run = f && f.state === "running" ? " · item " + (f.current || 1) + " of " + f.total : "";
      return ["info", "Flying · " + (t.mode || "") + run];
    }
    if (t.armed) return ["warn", "Armed. Propellers are live"];
    return ["ok", "Ready to fly"];
  }
  function paintBar() {
    var t = X.s, live = linked();
    $("vehDot").className = "dot " + (live ? "ok" : t.hb_age != null ? "bad" : "warn");
    $("vehName").textContent = t.vehicle && t.vehicle.sysid ? "Payra-" + String(t.vehicle.sysid).padStart(2, "0") : "No drone";
    $("modeName").textContent = live ? (t.mode || "—").replace("_", " ") : "—";
    var b = banner(), el = $("banner");
    el.className = "banner " + b[0];
    el.querySelector("span").textContent = b[1];
    var sats = t.satellites || 0, fix = t.gps_fix || 0;
    setInd("indGps", !live ? "" : fix >= 3 ? "ok" : "warn", live ? sats + " · " + (FIX[fix] || "—") : "—", !live ? 0 : fix < 3 ? 1 : sats >= 14 ? 4 : sats >= 10 ? 3 : sats >= 6 ? 2 : 1);
    var rc = t.rc_rssi;
    setInd("indRc", rc == null || !live ? "" : rc >= 50 ? "ok" : rc >= 25 ? "warn" : "bad", rc == null || !live ? "—" : rc + "%",
           rc == null || !live ? 0 : rc >= 75 ? 4 : rc >= 50 ? 3 : rc >= 25 ? 2 : rc > 0 ? 1 : 0);
    var bp = t.battery_pct;
    setInd("indBatt", bp == null || !live ? "" : bp >= 50 ? "ok" : bp >= 30 ? "warn" : "bad",
           bp == null || !live ? "—" : bp + "%", 0, live && t.voltage_v ? t.voltage_v.toFixed(1) + " V" : "");
    var age = t.hb_age, lk = $("indLink");
    lk.querySelector(".dot").className = "dot " + (live ? (age < 1.5 ? "ok" : "warn") : t.link && t.link.state === "searching" ? "warn" : "bad");
    html(lk.querySelector("b"), !X.ws || X.ws.readyState !== 1 ? "No bridge" : live ? (age < 1.5 ? "Good" : "Weak") + (t.link && VIA[t.link.via] ? "<em> · " + esc(VIA[t.link.via]) + "</em>" : "")
      : age != null ? "Lost" : "Searching");
    lk.title = "Vehicle link" + (t.link && t.link.label ? ": " + t.link.label : "");
    /* take control */
    var c = $("ctlBtn"), held = t.control;
    c.className = "ctl" + (mine() ? " mine" : held ? " other" : "");
    html(c, icon(mine() ? "unlock" : "lock") + "<span>" + (mine() ? "You have control" : held ? esc(held.name) + " has control" : "Take control") + "</span>");
    c.setAttribute("aria-label", mine() ? "You have control. Release it." : held ? held.name + " has control. Take over." : "Take control");
    var badge = $("msgBadge");
    badge.hidden = !X.unread;
    badge.textContent = X.unread > 99 ? "99+" : X.unread;
  }

  /* ------------------------------------------------------------------ left rail */
  function paintRail() {
    var t = X.s, live = linked(), fly = canFly(), flying = !!t.flying;
    var set = function (sel, on) { document.querySelectorAll(sel).forEach(function (b) { b.disabled = !on; }); };
    set('[data-act="takeoff"]', fly && !flying && (t.gps_fix || 0) >= 3);
    set('[data-act="rtl"], [data-act="land"], [data-act="hover"]', canStop());
    var arm = $("armBtn");
    arm.disabled = !(fly && !flying);
    arm.classList.toggle("armed", !!t.armed);
    arm.querySelector("span").textContent = t.armed ? "Disarm" : "Arm";
    set("[data-hold]", X.operator && live && flying && winchable() && (mine() || controlFree()));
    var fc = document.querySelector('[data-act="fc"]');
    fc.disabled = !(fly && ardupilot());
    fc.setAttribute("aria-pressed", String(X.fc));
    document.querySelector('[data-act="plan"]').setAttribute("aria-pressed", String(planner.isOpen()));
    $("modeBtn").disabled = !live;
  }
  function setFc(on) {
    X.fc = !!on;
    $("pad").hidden = !X.fc;
    if (!X.fc) { X.keys = {}; stopNudge(); }
    paintPad(); paintRail();
  }

  /* ------------------------------------------------------------------ instruments */
  var att = I.attitude($("attitude")), cmp = I.compass($("compass")), pose = I.pose($("pose"));
  // the drone in 3D, from the team's Gazebo model; the 2D drawing above stays when WebGL or the library is missing
  var d3 = window.Payra.drone3d ? window.Payra.drone3d.create($("pose3d"), { pad: "pad", fog: 0x0a1220, payload: false }) : null;   // the drone and its twin only, no box
  if (d3) d3.ready.then(function (ok) { if (ok) { document.body.classList.add("has-3d"); paintTwin(); } }, function () { d3 = null; });
  var CAMS = [["chase", "behind the drone"], ["side", "beside the drone"], ["top", "above the drone"]], camAt = 0;
  function paintHud() {
    var t = X.s, live = linked(), d = dronePt(), h = homePt();
    att.update(live ? t.roll_deg : 0, live ? t.pitch_deg : 0);
    $("attLabel").textContent = live && t.roll_deg != null ? "R " + Math.round(t.roll_deg) + "° · P " + Math.round(t.pitch_deg) + "°" : "R — · P —";
    var target = X.goto ? X.goto : null;
    cmp.update(live ? t.heading_deg : 0, live && d && h && dist(d, h) > 3 ? bearing(d, h) : null,
               live && d && target && dist(d, target) > 2 ? bearing(d, target) : live && t.wp_bearing != null && t.flying ? t.wp_bearing : null);
    $("hdg").textContent = live && t.heading_deg != null ? num(t.heading_deg, 1) + "°" : "—";
    $("rAlt").textContent = live ? num(t.alt_m, 1) : "—";
    $("rAsl").textContent = live ? num(t.alt_amsl, 1) : "—";
    $("rGs").textContent = live ? num(t.groundspeed_mps, 1) : "—";
    $("rVs").textContent = live && t.climb_mps != null ? (t.climb_mps > 0.05 ? "+" : "") + num(t.climb_mps, 1) : "—";
    $("rHome").textContent = live && d && h ? km(dist(d, h)) : "—";
    var f = X.flight, wp = live && t.flying && t.wp_dist != null && (t.mode === "AUTO" || t.mode === "Mission" || t.mode === "GUIDED") ? km(t.wp_dist) : "—";
    $("rWpL").textContent = f && f.state === "running" && f.current ? "Item " + f.current + "/" + f.total : "Waypoint";
    $("rWp").textContent = wp;
    $("rThr").textContent = live && t.throttle != null ? t.throttle : "—";
    $("rTether").textContent = live && t.tether_m != null ? num(t.tether_m, 1) : "—";
  }
  function paintTwin() {
    var t = X.s, tw = t.twin, pill = $("twinPill"), foot = $("twinFoot");
    var offset = null;
    if (tw && tw.lat != null && t.lat != null) {
      var dn = (tw.lat - t.lat) * M, de = (tw.lon - t.lon) * M * Math.cos(t.lat * RAD), dd = -((tw.alt_m || 0) - (t.alt_m || 0));
      var len = Math.hypot(dn, de, dd), k = len > 0 ? Math.min(2.6, len * 0.12) / len : 0;
      offset = [dn * k, de * k, dd * k];
    }
    if (d3 && d3.ok) {
      var live3 = linked(), dp = dronePt(), hp = homePt(), cl = Math.cos((t.lat || 0) * RAD);
      d3.set({ roll: live3 ? t.roll_deg || 0 : 0, pitch: live3 ? t.pitch_deg || 0 : 0, heading: t.heading_deg || 0, alt: live3 ? Math.max(0, t.alt_m || 0) : 0,
               armed: live3 && !!t.armed, throttle: t.throttle || 0,
               vn: live3 ? t.vn || 0 : 0, ve: live3 ? t.ve || 0 : 0, vd: live3 ? t.vd || 0 : 0,
               n: dp && hp ? (dp.lat - hp.lat) * M : null, e: dp && hp ? (dp.lon - hp.lon) * M * cl : null });
      d3.twin(offset ? { dn: (tw.lat - t.lat) * M, de: (tw.lon - t.lon) * M * cl, dd: -((tw.alt_m || 0) - (t.alt_m || 0)),
                         roll: tw.roll_deg, pitch: tw.pitch_deg, heading: tw.heading_deg } : null);
    } else if (document.body.classList.contains("show-twin") && !X.twinFrame) {
      pose.draw({ roll: t.roll_deg, pitch: t.pitch_deg, heading: t.heading_deg, alt: t.alt_m },
                offset ? { offset: offset, roll: tw.roll_deg, pitch: tw.pitch_deg, heading: tw.heading_deg != null ? tw.heading_deg : t.heading_deg } : null);
    }
    var viewer = (tw && tw.viewer) || settings.twinUrl;
    $("twinViewBtn").hidden = !viewer;
    if (!tw) {
      pill.className = "pill"; pill.textContent = "Not connected";
      html(foot, "The drone's own pose. A digital twin that connects to the bridge (" + esc(location.hostname || "localhost") + ":" + X.wsPort + ") is drawn beside it.");
      return;
    }
    var age = tw.age, dv = tw.divergence_m;
    var dh = tw.heading_deg != null && t.heading_deg != null ? Math.abs(((tw.heading_deg - t.heading_deg + 540) % 360) - 180) : 0;
    if (age == null || age > 2) { pill.className = "pill warn"; pill.textContent = "Stale"; }
    else if (dv == null) { pill.className = "pill ok"; pill.textContent = "Connected"; }
    else if (dv < 2 && dh > 10) { pill.className = "pill warn"; pill.textContent = "Heading " + Math.round(dh) + "° off"; }
    else if (dv < 2) { pill.className = "pill ok"; pill.textContent = "In sync · " + dv.toFixed(1) + " m"; }
    else if (dv < 8) { pill.className = "pill warn"; pill.textContent = "Off by " + dv.toFixed(1) + " m"; }
    else { pill.className = "pill bad"; pill.textContent = "Off by " + Math.round(dv) + " m"; }
    html(foot, "<b>" + esc(tw.name) + "</b>" + (tw.note ? " · " + esc(tw.note) : "") + (tw.health && tw.health !== "ok" ? " · health: " + esc(tw.health) : "") +
               (dh > 10 ? " · " + (dv != null ? dv.toFixed(1) + " m apart; " : "") + "heading: drone " + Math.round(t.heading_deg) + "° (white), twin " + Math.round(tw.heading_deg) + "° (cyan)" : ""));
  }

  /* ------------------------------------------------------------------ map */
  var map = L.map("map", { zoomControl: false, maxZoom: 21, attributionControl: true, worldCopyJump: true });
  map.attributionControl.setPosition("topright");               // the bottom corners belong to the video and twin panels
  map.attributionControl.setPrefix(false);
  L.control.scale({ position: "topright", imperial: false, maxWidth: 110 }).addTo(map);
  var start = C.area ? { lat: C.area.lat, lon: C.area.lng } : { lat: 23.7726, lon: 90.4253 };
  map.setView([start.lat, start.lon], 17);
  var ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
  var tiles = {
    sat: L.tileLayer(ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxNativeZoom: 19, maxZoom: 21, attribution: "Imagery &copy; Esri, Maxar" }),
    roads: L.tileLayer(ESRI + "Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", { maxNativeZoom: 19, maxZoom: 21, opacity: .85 }),
    labels: L.tileLayer(ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxNativeZoom: 19, maxZoom: 21 }),
    street: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxNativeZoom: 19, maxZoom: 21, attribution: "&copy; OpenStreetMap contributors" })
  };
  var LAYERS = { sat: ["sat", "roads", "labels"], satplain: ["sat"], street: ["street"] };
  function useLayer(name) {
    if (!LAYERS[name]) name = "sat";
    Object.keys(tiles).forEach(function (k) { if (map.hasLayer(tiles[k])) map.removeLayer(tiles[k]); });
    LAYERS[name].forEach(function (k) { tiles[k].addTo(map); });
    settings.layer = name; write(SKEY, settings);
  }
  useLayer(settings.layer);

  function droneIcon(cls) {
    var arms = "", rotors = "";
    for (var k = 0; k < 6; k++) {
      var a = 60 * k * RAD, x = 24 + 16 * Math.sin(a), y = 24 - 16 * Math.cos(a);
      arms += "M24 24L" + x.toFixed(1) + " " + y.toFixed(1);
      rotors += '<circle class="rotor" cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="5.8"/>';
    }
    return L.divIcon({ className: "mk-drone" + (cls ? " " + cls : ""), iconSize: [54, 54], iconAnchor: [27, 27],
      html: '<div class="rot"><svg viewBox="0 0 48 48" aria-hidden="true"><path class="arm" d="' + arms + '"/>' + rotors +
            '<circle class="body" cx="24" cy="24" r="6.5"/><path class="nose" d="M24 10.5l3.8 6.5h-7.6z"/></svg></div>' });
  }
  function placeIcon(kind, sym) {
    return L.divIcon({ className: "mk-place " + kind, iconSize: [30, 30], iconAnchor: [15, 15], html: icon(sym) });
  }
  var mk = { drone: null, rot: null, home: null, pad: null, twin: null, twinLine: null, goto: null,
             trail: L.polyline([], { className: "path-trail", weight: 3, interactive: false }).addTo(map),
             onboard: L.layerGroup().addTo(map), area: null };

  function paintMap() {
    var t = X.s, d = dronePt(), h = homePt(), dp = padPt();
    if (dp) {
      if (!mk.pad) mk.pad = L.marker([dp.lat, dp.lon], { icon: placeIcon("pad", "store"), keyboard: false, zIndexOffset: 100 }).addTo(map).bindTooltip("The drone's pad, at its restaurant");
      else mk.pad.setLatLng([dp.lat, dp.lon]);
      var r = C.serviceRadiusM || 1000;                          // how far the restaurant's drones deliver
      if (settings.area && !mk.area) mk.area = L.circle([dp.lat, dp.lon], { radius: r, className: "area-service", weight: 1.5, interactive: false }).addTo(map);
      if (mk.area) { mk.area.setLatLng([dp.lat, dp.lon]); if (!settings.area) { map.removeLayer(mk.area); mk.area = null; } }
    }
    if (h && linked()) {
      if (!mk.home) mk.home = L.marker([h.lat, h.lon], { icon: L.divIcon({ className: "mk-home", iconSize: [24, 24], iconAnchor: [12, 12], html: "H" }), keyboard: false, zIndexOffset: 200 })
        .addTo(map).bindTooltip("Home: where the drone last armed");
      else mk.home.setLatLng([h.lat, h.lon]);
    }
    if (d) {
      if (!mk.drone) {
        mk.drone = L.marker([d.lat, d.lon], { icon: droneIcon(), keyboard: false, interactive: false, zIndexOffset: 1000 }).addTo(map);
        mk.rot = mk.drone.getElement().querySelector(".rot");
      }
      mk.drone.setLatLng([d.lat, d.lon]);
      mk.rot.style.transform = "rotate(" + (t.heading_deg || 0).toFixed(1) + "deg)";
      mk.drone.getElement().style.opacity = linked() ? 1 : 0.45;
      if (!X.centred) { X.centred = true; map.setView([d.lat, d.lon], Math.max(map.getZoom(), 17), { animate: false }); }
      if (X.follow) map.panTo([d.lat, d.lon], { animate: false });
      if (settings.trail && t.flying) {
        var pts = mk.trail.getLatLngs(), last = pts[pts.length - 1];
        if (!last || dist({ lat: last.lat, lon: last.lng }, d) > 2) { mk.trail.addLatLng([d.lat, d.lon]); if (pts.length > 3000) mk.trail.setLatLngs(pts.slice(-2500)); }
      }
      if (X.goto && dist(d, X.goto) < 2 && Math.abs((t.alt_m || 0) - X.goto.alt) < 1.5) clearGoto();
    }
    var tw = t.twin;
    if (tw && tw.lat != null) {
      if (!mk.twin) mk.twin = L.marker([tw.lat, tw.lon], { icon: droneIcon("twin"), keyboard: false, interactive: false, zIndexOffset: 900 }).addTo(map);
      mk.twin.setLatLng([tw.lat, tw.lon]);
      mk.twin.getElement().querySelector(".rot").style.transform = "rotate(" + (tw.heading_deg || 0) + "deg)";
      if (!mk.twinLine) mk.twinLine = L.polyline([], { className: "line-twin", weight: 2, interactive: false }).addTo(map);
      mk.twinLine.setLatLngs(d ? [[d.lat, d.lon], [tw.lat, tw.lon]] : []);
    } else if (mk.twin) { map.removeLayer(mk.twin); map.removeLayer(mk.twinLine); mk.twin = mk.twinLine = null; }
  }
  function paintOnboard() {
    mk.onboard.clearLayers();
    var f = X.flight;
    if (!f || !f.path || !f.path.length || f.state === "idle") return;
    var line = f.path.map(function (p) { return [p[0], p[1]]; });
    L.polyline(line, { className: "path-onboard", weight: 3, dashArray: f.state === "running" ? null : "6 6", interactive: false }).addTo(mk.onboard);
    f.path.forEach(function (p, i) {
      L.marker([p[0], p[1]], { icon: L.divIcon({ className: "mk-wp drone", iconSize: [18, 18], iconAnchor: [9, 9], html: "<b>" + (i + 1) + "</b>" }), keyboard: false, interactive: false }).addTo(mk.onboard);
    });
  }
  function setGoto(lat, lon, alt) {
    X.goto = { lat: lat, lon: lon, alt: alt };
    if (!mk.goto) mk.goto = L.marker([lat, lon], { icon: L.divIcon({ className: "mk-goto", iconSize: [34, 34], iconAnchor: [17, 17], html: icon("locate") }), keyboard: false, interactive: false }).addTo(map);
    else mk.goto.setLatLng([lat, lon]);
  }
  function clearGoto() { X.goto = null; if (mk.goto) { map.removeLayer(mk.goto); mk.goto = null; } }
  function fitAll() {
    var pts = [], d = dronePt(), h = homePt(), dp = padPt();
    [d, h, dp, X.goto].forEach(function (p) { if (p) pts.push([p.lat, p.lon]); });
    planner.plan().items.forEach(function (i) { if (i.lat != null) pts.push([i.lat, i.lon]); });
    if (X.flight && X.flight.path) X.flight.path.forEach(function (p) { pts.push([p[0], p[1]]); });
    if (pts.length === 1) map.setView(pts[0], 17); else if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [90, 90], maxZoom: 18 });
  }
  map.on("dragstart", function () { if (X.follow) { X.follow = false; paintTools(); } });
  map.on("mousemove", function (e) { $("cursor").textContent = e.latlng.lat.toFixed(6) + ", " + e.latlng.lng.toFixed(6); });
  map.on("mouseout", function () { $("cursor").textContent = ""; });
  map.on("contextmenu", function (e) { openContext(e); });
  function paintTools() { document.querySelector('[data-act="follow"]').setAttribute("aria-pressed", String(X.follow)); }

  /* ------------------------------------------------------------------ the confirm bar: press and hold, so nothing flies by accident */
  var CF = { run: null, slider: null, t0: 0, tick: 0, timer: 0 }, HOLD_MS = 700;
  function confirmBar(o) {
    closeMenus();
    CF.run = o.run; CF.slider = o.slider || null;
    $("cfTitle").textContent = o.title;
    $("cfBody").textContent = o.body || "";
    var sw = $("cfSliderWrap"), sl = $("cfSlider");
    sw.hidden = !o.slider;
    if (o.slider) {
      $("cfSliderLabel").textContent = o.slider.label;
      sl.min = o.slider.min; sl.max = o.slider.max; sl.step = o.slider.step || 1; sl.value = o.slider.value;
      var show = function () { $("cfSliderVal").textContent = sl.value + " " + (o.slider.unit || ""); if (o.slider.onInput) o.slider.onInput(+sl.value); };
      sl.oninput = show; show();
    }
    var h = $("cfHold");
    h.className = "hold" + (o.danger ? " danger" : "");
    $("cfHoldLabel").textContent = o.label || "Hold to confirm";
    h.querySelector(".fill").style.width = "0";
    $("confirm").hidden = false;
    h.focus({ preventScroll: true });
    clearTimeout(CF.timer);
    CF.timer = setTimeout(cancelConfirm, 30000);
  }
  function cancelConfirm() {
    clearInterval(CF.tick);
    clearTimeout(CF.timer);
    $("confirm").hidden = true;
    CF.run = null;
    if (CF.slider && CF.slider.onCancel) CF.slider.onCancel();
  }
  function holdStart() {
    if (!CF.run || CF.t0) return;
    CF.t0 = performance.now();
    var h = $("cfHold"), fill = h.querySelector(".fill");
    h.classList.add("filling");
    CF.tick = setInterval(function () {                     // a plain timer: animation frames stop in background tabs
      var k = Math.min(1, (performance.now() - CF.t0) / HOLD_MS);
      fill.style.width = (k * 100).toFixed(1) + "%";
      if (k < 1) return;
      var run = CF.run, v = CF.slider ? +$("cfSlider").value : null;
      CF.t0 = 0; CF.slider = null; h.classList.remove("filling");
      cancelConfirm();
      run(v);
    }, 16);
  }
  function holdStop() {
    if (!CF.t0) return;
    CF.t0 = 0;
    clearInterval(CF.tick);
    var h = $("cfHold");
    h.classList.remove("filling");
    h.querySelector(".fill").style.width = "0";
  }
  $("cfHold").addEventListener("pointerdown", function (e) { e.preventDefault(); holdStart(); });
  ["pointerup", "pointerleave", "pointercancel"].forEach(function (ev) { $("cfHold").addEventListener(ev, holdStop); });
  $("cfHold").addEventListener("keydown", function (e) { if ((e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); holdStart(); } });
  $("cfHold").addEventListener("keyup", function (e) { if (e.key === "Enter" || e.key === " ") holdStop(); });

  /* ------------------------------------------------------------------ flying */
  function needControl() {
    if (!X.operator) { openKey(true); return false; }
    if (!mine()) { toast(X.s.control ? X.s.control.name + " has control." : "Take control first.", "warn"); return false; }
    if (!linked()) { toast("No contact with the drone.", "bad"); return false; }
    return true;
  }
  function flyTo(lat, lon, label) {
    if (!needControl()) return;
    if (!X.s.flying) { map.setView([lat, lon], Math.max(map.getZoom(), 17)); return toast("Take off first, then fly there.", "warn"); }
    var d = dronePt(), far = d ? dist(d, { lat: lat, lon: lon }) : 0, max = (X.hello && X.hello.limits && X.hello.limits.max_goto) || 2000;
    if (far > max) return toast("That is " + km(far) + " away; 'Fly here' goes at most " + km(max) + ". Plan a mission instead.", "warn");
    setGoto(lat, lon, X.s.alt_m || 20);
    confirmBar({ title: "Fly to " + (label || "this point"), body: km(far) + " away, in a straight line at the height you choose.",
                 slider: { label: "Height", min: 5, max: MAX_ALT, value: Math.round(Math.max(5, Math.min(MAX_ALT, X.s.alt_m || 20))), unit: "m",
                           onInput: function (v) { if (X.goto) X.goto.alt = v; }, onCancel: function () { if (!X.gotoSent) clearGoto(); } },
                 label: "Hold to fly there",
                 run: function (alt) { X.gotoSent = true; setGoto(lat, lon, alt); send({ cmd: "goto", lat: lat, lon: lon, alt: alt }); setTimeout(function () { X.gotoSent = false; }, 50); } });
  }
  var actions = {
    takeoff: function () {
      if (!needControl()) return;
      confirmBar({ title: "Take off", body: "The drone arms, climbs straight up and holds there.", slider: { label: "Height", min: 5, max: MAX_ALT, value: settings.takeoff, unit: "m" },
                   label: "Hold to take off", run: function (alt) { settings.takeoff = alt; write(SKEY, settings); send({ cmd: "takeoff", alt: alt }); } });
    },
    rtl: function () { confirmBar({ title: "Return home", body: "Climbs to the return height, flies home and lands there.", label: "Hold to return", run: function () { clearGoto(); send({ cmd: "rtl" }); } }); },
    land: function () { confirmBar({ title: "Land here", body: "Descends straight down where it is now. The ground below must be clear.", label: "Hold to land", danger: true,
                                     run: function () { clearGoto(); send({ cmd: "land" }); } }); },
    hover: function () { clearGoto(); send({ cmd: "hover" }); toast("Holding position.", "ok"); },
    arm: function () {
      if (!needControl()) return;
      if (X.s.armed) return confirmBar({ title: "Disarm", body: "Stops the motors. Only on the ground.", label: "Hold to disarm", run: function () { send({ cmd: "disarm" }); } });
      confirmBar({ title: "Arm the motors", body: "The propellers start turning. Everyone stays clear.", label: "Hold to arm", danger: true, run: function () { send({ cmd: "arm" }); } });
    },
    fc: function () {
      if (!needControl()) return;
      if (!ardupilot()) return toast("Keyboard flying needs ArduPilot.", "warn");
      setFc(!X.fc);
      if (X.fc) toast("Keyboard flying on: W A S D move, Q E turn, R F up and down, Space stops.", "ok");
    },
    plan: function () { planner.toggle(); paintRail(); },
    "zoom-in": function () { map.zoomIn(); },
    "zoom-out": function () { map.zoomOut(); },
    locate: function () { var d = dronePt(); if (d) map.setView([d.lat, d.lon], Math.max(map.getZoom(), 18)); else toast("No drone position yet.", "warn"); },
    follow: function () { X.follow = !X.follow; paintTools(); if (X.follow) actions.locate(); },
    fit: fitAll,
    "cf-cancel": cancelConfirm,
    "vid-source": function () { openSettings("sVideo"); },
    "vid-min": function () { $("video").classList.toggle("min"); $("video").classList.remove("big"); },
    "vid-max": function () { $("video").classList.toggle("big"); $("video").classList.remove("min"); },
    "twin-min": function () { $("twin").classList.toggle("min"); $("twin").classList.remove("big"); },
    "twin-big": function () { $("twin").classList.toggle("big"); $("twin").classList.remove("min"); },
    "twin-cam": function () {
      camAt = (camAt + 1) % CAMS.length;
      if (d3) d3.camera(CAMS[camAt][0]);
      var b = $("twinCamBtn"); b.title = "Camera: " + CAMS[camAt][1]; b.setAttribute("aria-label", b.title);
    },
    "twin-view": function () { toggleTwinFrame(); },
    "msgs-close": function () { $("msgs").hidden = true; $("msgBtn").setAttribute("aria-expanded", "false"); },
    "key-cancel": function () { $("keyDlg").close(); X.wantControl = false; },
    "set-cancel": function () { $("setDlg").close(); },
    signout: function () {
      send({ cmd: "logout" }); X.key = null; X.operator = false;
      try { sessionStorage.removeItem("payra.operatorKey"); } catch (e) { /* nothing stored */ }
      $("setDlg").close(); setFc(false); paintAll(); toast("Signed out. This station only watches now.", "ok");
    }
  };
  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-act]");
    if (b && !b.disabled && actions[b.dataset.act]) actions[b.dataset.act](b);
  });

  /* take control */
  function takeControl(force) { send({ cmd: "control_take", name: settings.name || "Pilot", force: !!force }); }
  $("ctlBtn").addEventListener("click", function () {
    if (!X.operator) return openKey(true);
    if (mine()) { setFc(false); return send({ cmd: "control_release" }); }
    if (X.s.control) return confirmBar({ title: "Take over from " + X.s.control.name + "?", body: "They can no longer fly. Tell them first.", label: "Hold to take over", danger: true,
                                         run: function () { takeControl(true); } });
    takeControl(false);
  });
  function openKey(thenControl) {
    X.wantControl = !!thenControl;
    $("keyErr").textContent = "";
    $("keyInput").value = "";
    $("nameInput").value = settings.name || "";
    $("keyDlg").showModal();
    $("keyInput").focus();
  }
  $("keyForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var k = $("keyInput").value.trim();
    if (!k) return;
    settings.name = $("nameInput").value.trim().slice(0, 30); write(SKEY, settings);
    X.key = k;
    if (!send({ cmd: "auth", token: k })) $("keyErr").textContent = "The bridge isn't reachable.";
  });

  /* winch: runs only while held */
  var winch = { dir: null, timer: 0 };
  function winchStart(b) {
    if (winch.dir || b.disabled) return;
    winch.dir = b.dataset.hold;
    b.classList.add("running");
    send({ cmd: "winch", dir: winch.dir });
    winch.timer = setInterval(function () { send({ cmd: "winch", dir: winch.dir }); }, 200);
  }
  function winchStop() {
    if (!winch.dir) return;
    clearInterval(winch.timer);
    winch.dir = null;
    send({ cmd: "winch", dir: "hold" });
    document.querySelectorAll("[data-hold].running").forEach(function (b) { b.classList.remove("running"); });
  }
  document.addEventListener("pointerdown", function (e) { var b = e.target.closest("[data-hold]"); if (b) { e.preventDefault(); winchStart(b); } });
  ["pointerup", "pointercancel"].forEach(function (ev) { document.addEventListener(ev, winchStop); });
  window.addEventListener("blur", function () { winchStop(); releaseKeys(); });

  /* keyboard flying: velocity commands ten times a second while keys are down; the bridge stops the drone 0.5 s after they end */
  var KEYS = { w: ["fwd", 1], s: ["fwd", -1], a: ["right", -1], d: ["right", 1], q: ["yaw", -1], e: ["yaw", 1], r: ["down", -1], f: ["down", 1] };
  function keyFlying() { return X.fc && canFly() && X.s.flying && ardupilot(); }
  function nudge() {
    if (!keyFlying()) return;
    var v = { fwd: 0, right: 0, down: 0, yaw: 0 }, spd = +$("padSpeed").value;
    Object.keys(X.keys).forEach(function (k) { var m = KEYS[k]; if (m) v[m[0]] += m[1]; });
    send({ cmd: "nudge", fwd: v.fwd * spd, right: v.right * spd, down: v.down * Math.min(1.5, spd * 0.6), yaw: v.yaw * 30 });
  }
  function startNudge() { if (!X.nudgeTimer) { nudge(); X.nudgeTimer = setInterval(nudge, 100); } }
  function stopNudge() {
    if (X.nudgeTimer) { clearInterval(X.nudgeTimer); X.nudgeTimer = 0; if (keyFlying()) send({ cmd: "nudge", fwd: 0, right: 0, down: 0, yaw: 0 }); }
  }
  function releaseKeys() { X.keys = {}; stopNudge(); paintPad(); }
  function typing(e) { var t = e.target; return t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable); }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { if (!$("confirm").hidden) cancelConfirm(); closeMenus(); return; }
    if (!X.fc || typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    var k = e.key.toLowerCase();
    if (k === " " && !e.target.closest("button")) { e.preventDefault(); releaseKeys(); if (X.s.flying) actions.hover(); return; }
    if (!KEYS[k]) return;
    e.preventDefault();
    if (!keyFlying()) { if (!e.repeat) toast(X.s.flying ? "Take control to fly with the keys." : "Take off first.", "warn"); return; }
    X.keys[k] = true; paintPad(); startNudge();
  });
  document.addEventListener("keyup", function (e) {
    var k = e.key.toLowerCase();
    if (!X.keys[k]) return;
    delete X.keys[k]; paintPad();
    if (!Object.keys(X.keys).length) stopNudge();
  });
  $("pad").addEventListener("pointerdown", function (e) {
    var kb = e.target.closest("kbd");
    if (!kb) return;
    e.preventDefault();
    if (!keyFlying()) return toast(X.s.flying ? "Take control to fly." : "Take off first.", "warn");
    kb.setPointerCapture && kb.setPointerCapture(e.pointerId);
    X.keys[kb.dataset.k] = true; paintPad(); startNudge();
  });
  ["pointerup", "pointercancel", "lostpointercapture"].forEach(function (ev) {
    $("pad").addEventListener(ev, function (e) { var kb = e.target.closest("kbd"); if (kb && X.keys[kb.dataset.k]) { delete X.keys[kb.dataset.k]; paintPad(); if (!Object.keys(X.keys).length) stopNudge(); } });
  });
  $("padSpeed").addEventListener("input", function () { $("padSpd").textContent = (+this.value).toFixed(1); });
  function paintPad() {
    document.querySelectorAll("#pad kbd").forEach(function (k) { k.classList.toggle("on", !!X.keys[k.dataset.k]); });
    $("pad").classList.toggle("off", !keyFlying());
    $("padNote").textContent = keyFlying() ? "Space stops and hovers" : !X.s.flying ? "Take off to fly with the keys" : "Take control to fly with the keys";
  }

  /* ------------------------------------------------------------------ menus */
  var openMenu = null;
  function closeMenus() {
    document.querySelectorAll(".menu").forEach(function (m) { m.hidden = true; });
    document.querySelectorAll("[data-menu]").forEach(function (b) { b.setAttribute("aria-expanded", "false"); });
    openMenu = null;
  }
  function place(menu, anchor) {
    var r = anchor.getBoundingClientRect(), w = menu.offsetWidth, left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    if (anchor.closest(".tools")) left = r.left - w - 8;
    menu.style.left = left + "px";
    menu.style.top = (anchor.closest(".tools") ? r.top : r.bottom + 6) + "px";
  }
  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-menu]");
    if (b) {
      var id = b.dataset.menu, menu = $(id), was = openMenu === id;
      closeMenus();
      if (was) return;
      fillMenu[id](menu);
      menu.hidden = false; b.setAttribute("aria-expanded", "true"); openMenu = id;
      place(menu, b);
      var first = menu.querySelector("input, .mi:not(:disabled)");
      if (first) first.focus({ preventScroll: true });
      return;
    }
    if (openMenu && !e.target.closest(".menu")) closeMenus();
  });
  var MODE_HELP = {
    LOITER: "Holds its place; the RC sticks move it", POSHOLD: "Like Loiter, stops harder", ALT_HOLD: "Holds height only; drifts with the wind",
    GUIDED: "Takes 'Fly here' and keyboard flying", AUTO: "Flies the mission on the drone", BRAKE: "Stops as fast as it can, and holds",
    RTL: "Returns home and lands", SMART_RTL: "Returns the way it came", LAND: "Lands where it is",
    Position: "Holds its place; sticks move it", Altitude: "Holds height only", Hold: "Holds where it is; takes 'Fly here'",
    Mission: "Flies the mission on the drone", Return: "Returns home and lands", Land: "Lands where it is"
  };
  var fillMenu = {
    modeMenu: function (m) {
      var modes = X.s.modes || [], cur = X.s.mode;
      m.innerHTML = '<p class="mh">Flight mode</p>' + (modes.length ? modes.map(function (md) {
        return '<button type="button" class="mi' + (md === cur ? " on" : "") + '" role="menuitemradio" aria-checked="' + (md === cur) + '" data-mode="' + md + '"' + (canFly() ? "" : " disabled") + ">" +
          '<span class="grow"><b>' + esc(md.replace("_", " ")) + "</b><small>" + esc(MODE_HELP[md] || "") + "</small></span></button>";
      }).join("") : '<p class="empty">No drone connected.</p>') + (canFly() || !modes.length ? "" : '<p class="empty">Take control to change the mode.</p>');
      m.onclick = function (e) {
        var b = e.target.closest("[data-mode]");
        if (!b || b.disabled) return;
        closeMenus();
        var md = b.dataset.mode;
        if (/^(AUTO|Mission|LAND|Land|RTL|SMART_RTL|Return)$/.test(md)) {
          return confirmBar({ title: "Switch to " + md.replace("_", " "), body: MODE_HELP[md] + ".", label: "Hold to switch", run: function () { send({ cmd: "mode", mode: md }); } });
        }
        send({ cmd: "mode", mode: md });
      };
    },
    vehMenu: function (m) {
      var t = X.s, v = t.vehicle || {}, live = linked();
      m.innerHTML = '<p class="mh">Vehicle</p>' + (v.sysid
        ? '<div class="mi" role="menuitem"><span class="ico">' + icon("hover") + '</span><span class="grow"><b>Payra-' + String(v.sysid).padStart(2, "0") + "</b><small>" +
            esc([v.frame, v.firmware, t.autopilot].filter(Boolean).join(" · ")) + "</small></span></div>" +
          '<div class="mi" role="menuitem"><span class="ico">' + icon("signal") + '</span><span class="grow"><b>' + (live ? "Connected" : "No contact") + "</b><small>" +
            esc((t.link && t.link.label) || "") + (t.hb_age != null ? " · heard " + t.hb_age + " s ago" : "") + "</small></span></div>" +
          (t.home_lat != null ? '<div class="mi" role="menuitem"><span class="ico">' + icon("home") + '</span><span class="grow"><b>Home</b><small class="mono">' + t.home_lat.toFixed(6) + ", " + t.home_lon.toFixed(6) + "</small></span></div>" : "") +
          '<div class="mrow"><button type="button" class="btn sm" data-vact="locate">' + icon("locate") + "Centre on it</button></div>"
        : '<p class="empty">No drone yet. The bridge is looking' + (t.link && t.link.label ? " on " + esc(t.link.label) : "") + ". Start Mission Planner's simulator or connect the radio.</p>");
      m.onclick = function (e) { if (e.target.closest("[data-vact]")) { closeMenus(); actions.locate(); } };
    },
    gotoMenu: function (m) {
      var q = (m.dataset.q || "").toLowerCase(), d = dronePt(), list = [];
      if (d) list.push({ name: "The drone", sub: "Centre the map on it", kind: "", sym: "hover", lat: d.lat, lon: d.lon, centre: true });
      var h = homePt(); if (h) list.push({ name: "Home", sub: "Where it last armed", kind: "pad", sym: "home", lat: h.lat, lon: h.lon });
      var dp = padPt(); if (dp) list.push({ name: "Its pad", sub: "The drone's pad, at its restaurant", kind: "pad", sym: "store", lat: dp.lat, lon: dp.lon });
      (C.restaurants || []).forEach(function (r) { if (r.lat != null) list.push({ name: r.name, sub: "Restaurant", kind: "rest", sym: "store", lat: r.lat, lon: r.lng }); });
      (X.orders || []).filter(function (o) { return o.stage !== "done" && o.stage !== "cancelled" && o.stage !== "missed"; }).forEach(function (o) {
        list.push({ name: "Drop · " + o.id, sub: o.drop.line || "Customer drop spot", kind: "drop", sym: "pin", lat: o.drop.lat, lon: o.drop.lng });
      });
      read(PKEY, []).forEach(function (p, i) { list.push({ name: p.name, sub: "Saved place", kind: "saved", sym: "star", lat: p.lat, lon: p.lon, saved: i }); });
      var rows = list.filter(function (p) { return !q || (p.name + " " + p.sub).toLowerCase().indexOf(q) >= 0; });
      m.innerHTML = '<label class="msearch">' + icon("search") + '<input type="search" placeholder="Search places…" aria-label="Search places" value="' + esc(m.dataset.q || "") + '"></label>' +
        (rows.length ? rows.map(function (p, i) {
          return '<div class="mi" role="menuitem" tabindex="0" data-pi="' + i + '"><span class="ico ' + p.kind + '">' + icon(p.sym) + '</span><span class="grow"><b>' + esc(p.name) + "</b><small>" + esc(p.sub) +
            (d && !p.centre ? " · " + km(dist(d, p)) : "") + "</small></span>" + (p.saved != null ? '<button type="button" class="x" data-del="' + p.saved + '" aria-label="Forget ' + esc(p.name) + '">' + icon("trash") + "</button>" : "") + "</div>";
        }).join("") : '<p class="empty">Nothing matches.</p>') +
        '<p class="empty small">Right-click the map (or press and hold) to save a place or fly there.</p>';
      var input = m.querySelector("input");
      input.addEventListener("input", function () { m.dataset.q = input.value; fillMenu.gotoMenu(m); var i2 = m.querySelector("input"); i2.focus(); i2.setSelectionRange(i2.value.length, i2.value.length); });
      m.onclick = function (e) {
        var del = e.target.closest("[data-del]"), row = e.target.closest("[data-pi]");
        if (del) { e.stopPropagation(); var all = read(PKEY, []); all.splice(+del.dataset.del, 1); write(PKEY, all); return fillMenu.gotoMenu(m); }
        if (!row) return;
        var p = rows[+row.dataset.pi];
        closeMenus();
        if (p.centre || !canFly() || !X.s.flying) { map.setView([p.lat, p.lon], Math.max(map.getZoom(), 17)); if (!p.centre && X.s.flying && !canFly()) toast("Take control to fly there.", "warn"); return; }
        flyTo(p.lat, p.lon, p.name);
      };
      m.onkeydown = function (e) { if (e.key === "Enter" && e.target.dataset.pi != null) e.target.click(); };
    },
    libMenu: function (m) { planner.renderLibrary(m, closeMenus); },
    layerMenu: function (m) {
      var opts = [["sat", "Satellite with roads and names"], ["satplain", "Satellite only"], ["street", "Street map"]];
      m.innerHTML = '<p class="mh">Map</p>' + opts.map(function (o) { return '<button type="button" class="mi' + (settings.layer === o[0] ? " on" : "") + '" data-layer="' + o[0] + '">' + esc(o[1]) + "</button>"; }).join("");
      m.onclick = function (e) { var b = e.target.closest("[data-layer]"); if (b) { useLayer(b.dataset.layer); closeMenus(); } };
    }
  };
  function openContext(e) {
    closeMenus();
    var m = $("ctxMenu"), ll = e.latlng, flyable = canFly() && X.s.flying;
    m.innerHTML = '<p class="mh">' + ll.lat.toFixed(6) + ", " + ll.lng.toFixed(6) + "</p>" +
      '<button type="button" class="mi" data-c="fly"' + (flyable ? "" : " disabled") + ">" + icon("locate") + '<span class="grow">Fly here' + (flyable ? "" : "<small>" + (X.s.flying ? "Take control first" : "The drone must be flying") + "</small>") + "</span></button>" +
      '<button type="button" class="mi" data-c="wp">' + icon("plan") + '<span class="grow">Add a waypoint here</span></button>' +
      '<button type="button" class="mi" data-c="save">' + icon("star") + '<span class="grow">Save as a place</span></button>' +
      '<button type="button" class="mi" data-c="copy">' + icon("copy") + '<span class="grow">Copy the coordinates</span></button>';
    m.hidden = false;
    var x = e.originalEvent.clientX, y = e.originalEvent.clientY;
    m.style.left = Math.min(x, window.innerWidth - m.offsetWidth - 8) + "px";
    m.style.top = Math.min(y, window.innerHeight - m.offsetHeight - 8) + "px";
    openMenu = "ctxMenu";
    m.onclick = function (ev) {
      var b = ev.target.closest("[data-c]");
      if (!b || b.disabled) return;
      closeMenus();
      var c = b.dataset.c;
      if (c === "fly") flyTo(ll.lat, ll.lng);
      if (c === "wp") planner.addPoint(ll.lat, ll.lng);
      if (c === "copy") { var txt = ll.lat.toFixed(7) + ", " + ll.lng.toFixed(7); (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(function () { toast("Copied " + txt, "ok"); }, function () { toast(txt); }); }
      if (c === "save") askText("Save this place", "Name", "").then(function (name) {
        if (!name) return;
        var all = read(PKEY, []); all.push({ name: name, lat: ll.lat, lon: ll.lng }); write(PKEY, all.slice(-50));
        toast("Saved “" + name + "”. Find it under Go to.", "ok");
      });
    };
    var first = m.querySelector(".mi:not(:disabled)"); if (first) first.focus({ preventScroll: true });
  }

  /* ------------------------------------------------------------------ messages, video, twin viewer, settings */
  function paintMsgs() {
    var list = $("msgList");
    if (!list) return;
    list.innerHTML = X.msgs.length ? X.msgs.slice(0, 120).map(function (m) { return '<li class="' + esc(m.level) + '"><time>' + esc(clock(m.t)) + "</time><span>" + esc(m.text) + "</span></li>"; }).join("")
      : '<li class="dim">Nothing yet.</li>';
  }
  $("msgBtn").addEventListener("click", function () {
    var d = $("msgs"); d.hidden = !d.hidden;
    this.setAttribute("aria-expanded", String(!d.hidden));
    if (!d.hidden) { X.unread = 0; paintMsgs(); paintBar(); }
  });
  function videoUrl() {
    if (settings.video === "mp") return "http://" + (location.hostname || "127.0.0.1") + ":56781/hud.jpg";
    if (settings.video === "url" && /^https?:\/\//.test(settings.videoUrl)) return settings.videoUrl;
    return null;
  }
  function paintVideo() {
    var url = videoUrl(), body = $("vidBody");
    $("vidSrcName").textContent = settings.video === "mp" ? "Mission Planner HUD" : settings.video === "url" ? "Stream" : "No source";
    if (!url) { body.innerHTML = '<div class="nosig">' + icon("video-off") + "<span>No video signal</span></div>"; return; }
    if (body.dataset.url === url && body.querySelector("img")) return;
    body.dataset.url = url;
    body.innerHTML = '<div class="nosig">' + icon("video") + "<span>Connecting…</span></div>";
    var img = new Image();
    img.alt = "Video from " + $("vidSrcName").textContent;
    img.onload = function () { if (body.dataset.url === url) { body.innerHTML = ""; body.appendChild(img); } };
    img.onerror = function () { if (body.dataset.url === url) body.innerHTML = '<div class="nosig">' + icon("video-off") + "<span>No video signal from " + esc($("vidSrcName").textContent) + "</span></div>"; };
    img.src = url;
  }
  function toggleTwinFrame() {
    var url = (X.s.twin && X.s.twin.viewer) || settings.twinUrl, body = $("twinBody");
    if (X.twinFrame) { X.twinFrame.remove(); X.twinFrame = null; $("pose").hidden = false; $("twin").classList.remove("framed"); return; }
    if (!url) return;
    var f = document.createElement("iframe");
    f.src = url; f.title = "Digital twin viewer";
    f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-pointer-lock");
    f.style.position = "relative"; f.style.height = "160px";
    $("pose").hidden = true;
    $("twin").classList.add("framed");
    body.insertBefore(f, body.firstChild);
    X.twinFrame = f;
  }
  function openSettings(focusId) {
    $("sName").value = settings.name; $("sTakeoff").value = settings.takeoff; $("sVideo").value = settings.video; $("sVideoUrl").value = settings.videoUrl;
    $("sTwinUrl").value = settings.twinUrl; $("sFov").value = settings.fov; $("sTrail").checked = settings.trail; $("sArea").checked = settings.area;
    $("sVideoShow").checked = settings.showVideo; $("sTwinShow").checked = settings.showTwin;
    $("signoutBtn").hidden = !X.operator;
    $("setAbout").textContent = "Bridge " + (X.hello ? X.hello.version : "not connected") + " · " + (location.host || "this computer") + " · WebSocket port " + X.wsPort +
      (X.s.link && X.s.link.label ? " · drone via " + X.s.link.label : "");
    $("setDlg").showModal();
    if (focusId) $(focusId).focus();
  }
  $("setBtn").addEventListener("click", function () { openSettings(); });
  $("setForm").addEventListener("submit", function (e) {
    e.preventDefault();
    settings.name = $("sName").value.trim().slice(0, 30);
    settings.takeoff = Math.max(5, Math.min(MAX_ALT, +$("sTakeoff").value || 20));
    settings.video = $("sVideo").value; settings.videoUrl = $("sVideoUrl").value.trim();
    settings.twinUrl = $("sTwinUrl").value.trim(); settings.fov = Math.max(20, Math.min(120, +$("sFov").value || 66));
    settings.trail = $("sTrail").checked; settings.area = $("sArea").checked;
    settings.showVideo = $("sVideoShow").checked; settings.showTwin = $("sTwinShow").checked;
    if (!settings.trail) mk.trail.setLatLngs([]);
    write(SKEY, settings);
    $("setDlg").close();
    applyPanels(); paintVideo(); paintAll();
  });
  function applyPanels() {
    document.body.classList.toggle("show-video", !!settings.showVideo);
    document.body.classList.toggle("show-twin", !!settings.showTwin);
  }

  /* ------------------------------------------------------------------ the planner */
  var planner = P.planner.create({
    map: map, send: send, toast: toast, ask: function (t, b, y) { return ask(t, b, y, true); },
    confirm: function (o) { if (!needControl()) return; confirmBar(o); },
    can: function () { return { operator: X.operator, control: mine(), linked: linked(), flying: !!X.s.flying, ardupilot: ardupilot() }; },
    state: function () { return X.s.lat != null ? X.s : null; }, home: homePt, pad: padPt,
    settings: function () { return settings; },
    onOpen: function () { paintRail(); }
  });

  /* ------------------------------------------------------------------ paint everything */
  function paintAll() { paintBar(); paintRail(); paintHud(); paintMap(); paintTwin(); paintPad(); planner.refresh(); }
  applyPanels();
  paintVideo();
  paintAll();
  if (X.served) {
    fetch("/api/hello").then(function (r) { return r.json(); }).then(function (h) { if (h && h.ws_port) X.wsPort = h.ws_port; }).catch(function () {}).then(connect);
  }
  window.addEventListener("resize", function () { closeMenus(); schedule(); });
  // the panels stack above the HUD on narrow screens, so CSS needs its real height
  (function () {
    var hud = $("hud");
    function hudHeight() { document.documentElement.style.setProperty("--hud-h", Math.ceil(hud.getBoundingClientRect().height) + "px"); }
    if (window.ResizeObserver) new ResizeObserver(hudHeight).observe(hud);
    hudHeight();
  })();
  window.PayraPilot = { state: X, map: map, planner: planner, settings: settings, view3d: function () { return d3; } };        // for the browser console and tests
})();
