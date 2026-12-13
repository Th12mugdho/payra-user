/* Payra pilot station: the mission planner.

   A mission here is: an optional take-off, a list of items (waypoints, timed waits, holds, landings,
   speed changes) and what to do at the end. It is drawn on the map, edited there and in the list,
   saved in this browser, swapped with Mission Planner as a .waypoints file, and sent to the drone
   through the bridge, which reads it back and compares before it may start.

   Payra.planner.create(ctx) -> the planner. ctx is supplied by pilot.js:
     map, send(cmd), toast(text, kind), confirm(options), can() -> {operator, control, linked, flying, ardupilot},
     state() -> latest telemetry, home() -> {lat, lon, amsl}, pad() -> {lat, lon} (the drone's pad at its restaurant), settings() -> {fov, ...},
     onOpen(open) */
(function () {
  "use strict";
  var M = 111195, RAD = Math.PI / 180, MAX_ALT = 61, ENDURANCE_S = 8.6 * 60;
  var KEY = "payra.pilot.missions.v1";
  var TYPES = { waypoint: "Waypoint", loiter_time: "Wait here", loiter: "Hold here", land: "Land", speed: "Set speed" };
  var CMD = { takeoff: 22, waypoint: 16, loiter: 17, loiter_time: 19, rtl: 20, land: 21, speed: 178 };
  var NAME = {}; Object.keys(CMD).forEach(function (k) { NAME[CMD[k]] = k; });

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function uid() { return Math.random().toString(36).slice(2, 9); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function dist(a, b) { return Math.hypot((b.lat - a.lat) * M, (b.lon - a.lon) * M * Math.cos(a.lat * RAD)); }
  function km(m) { return m >= 1000 ? (m / 1000).toFixed(2) + " km" : Math.round(m) + " m"; }
  function mins(s) { var m = Math.floor(s / 60), r = Math.round(s % 60); return m ? m + " min " + (r ? r + " s" : "") : r + " s"; }
  function icon(id, cls) { return '<svg class="i' + (cls ? " " + cls : "") + '"><use href="#i-' + id + '"/></svg>'; }
  function positioned(it) { return it.lat != null && it.lon != null; }
  function blank(name) { return { id: uid(), name: name || "New mission", takeoff: true, takeoffAlt: 20, alt: 30, speed: 8, end: "rtl", items: [] }; }

  /* ---------------------------------------------------------------- survey: a lawnmower inside a polygon */
  function local(o) { return { x: function (p) { return (p.lon - o.lon) * M * Math.cos(o.lat * RAD); }, y: function (p) { return (p.lat - o.lat) * M },
                               back: function (x, y) { return { lat: o.lat + y / M, lon: o.lon + x / (M * Math.cos(o.lat * RAD)) }; } }; }
  function survey(poly, opt) {
    if (poly.length < 3) return { points: [], lanes: 0, area: 0, length: 0, spacing: 0 };
    var o = { lat: poly.reduce(function (s, p) { return s + p.lat; }, 0) / poly.length, lon: poly.reduce(function (s, p) { return s + p.lon; }, 0) / poly.length };
    var L = local(o), P = poly.map(function (p) { return [L.x(p), L.y(p)]; });
    var area = 0;
    for (var i = 0; i < P.length; i++) { var a = P[i], b = P[(i + 1) % P.length]; area += a[0] * b[1] - b[0] * a[1]; }
    area = Math.abs(area) / 2;
    var angle = opt.angle;
    if (angle == null) {                                         // along the longest edge: fewest turns
      var best = 0;
      for (i = 0; i < P.length; i++) {
        var p1 = P[i], p2 = P[(i + 1) % P.length], len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
        if (len > best) { best = len; angle = (Math.atan2(p2[0] - p1[0], p2[1] - p1[1]) / RAD + 360) % 180; }
      }
    }
    var width = 2 * opt.alt * Math.tan(opt.fov / 2 * RAD), spacing = Math.max(2, width * (1 - opt.overlap / 100));
    var th = (90 - angle) * RAD, c = Math.cos(th), s = Math.sin(th);          // turn the lanes onto the x axis
    var R = P.map(function (p) { return [p[0] * c + p[1] * s, -p[0] * s + p[1] * c]; });
    var ymin = Math.min.apply(null, R.map(function (p) { return p[1]; })), ymax = Math.max.apply(null, R.map(function (p) { return p[1]; }));
    var pts = [], lanes = 0, n = 0;
    for (var y = ymin + spacing / 2; y < ymax; y += spacing, n++) {
      var xs = [];
      for (i = 0; i < R.length; i++) {
        var u = R[i], v = R[(i + 1) % R.length];
        if ((u[1] <= y && v[1] > y) || (v[1] <= y && u[1] > y)) xs.push(u[0] + (y - u[1]) / (v[1] - u[1]) * (v[0] - u[0]));
      }
      xs.sort(function (p, q) { return p - q; });
      var segs = [];
      for (i = 0; i + 1 < xs.length; i += 2) segs.push([xs[i], xs[i + 1]]);
      if (n % 2) { segs.reverse(); segs = segs.map(function (g) { return [g[1], g[0]]; }); }
      segs.forEach(function (g) {
        [g[0], g[1]].forEach(function (x) { pts.push(L.back(x * c - y * s, x * s + y * c)); });
        lanes++;
      });
    }
    var length = 0;
    for (i = 1; i < pts.length; i++) length += dist(pts[i - 1], pts[i]);
    return { points: pts, lanes: lanes, area: area, length: length, spacing: spacing, angle: angle };
  }

  /* ---------------------------------------------------------------- the planner */
  function create(ctx) {
    var map = ctx.map, el = document.getElementById("planner");
    var plan = load("current") || blank(), sel = null, open = false, dirty = false, flight = null;
    var drawing = null;                                          // survey being drawn: {poly: [], opts, done}
    var layers = { group: L.layerGroup(), line: null, endLine: null, markers: {}, survey: L.layerGroup() };

    function load(which) {
      try {
        if (which === "current") return JSON.parse(localStorage.getItem(KEY + ".current"));
        return JSON.parse(localStorage.getItem(KEY)) || [];
      } catch (e) { return which === "current" ? null : []; }
    }
    function store(list) { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) { ctx.toast("This browser won't keep missions (private mode?).", "warn"); } }
    function keep() { try { localStorage.setItem(KEY + ".current", JSON.stringify(plan)); } catch (e) { /* fine */ } }
    function changed() { dirty = true; keep(); draw(); }

    /* ---- facts about the mission */
    function start() {
      var s = ctx.state();
      if (s && s.lat != null) return { lat: s.lat, lon: s.lon };
      var h = ctx.home(); if (h && h.lat != null) return h;
      var d = ctx.pad(); return d && d.lat != null ? d : null;
    }
    function stats() {
      var from = start(), pts = plan.items.filter(positioned), time = 0, length = 0, prev = from, alt = 0, warn = [], speed = plan.speed;
      if (plan.takeoff) { time += plan.takeoffAlt / 2.5; alt = plan.takeoffAlt; }
      plan.items.forEach(function (it) {
        if (it.cmd === "speed") { speed = it.speed || speed; return; }
        if (!positioned(it)) return;
        if (prev) { var d = dist(prev, it); length += d; time += d / Math.max(1, speed); }
        var a = it.cmd === "land" ? 0 : it.alt;
        time += Math.abs(a - alt) / (a > alt ? 2.5 : 1.5) + (it.hold || 0);
        alt = a; prev = it;
      });
      if (plan.end === "rtl" && prev && from) { var back = dist(prev, from); length += back; time += back / Math.max(1, speed) + alt / 1.5; }
      else if (plan.end === "land") time += alt / 1.5;
      var pad = ctx.pad(), radius = (window.Payra && Payra.config && Payra.config.serviceRadiusM) || 1000;   // the restaurant delivers within it
      var outside = pad && pad.lat != null ? pts.filter(function (p) { return dist(pad, p) > radius; }).length : 0;
      if (outside) warn.push(outside + " outside the delivery area");
      if (length > 2000) warn.push("longer than the 2 km a battery flies");
      var battery = Math.round(time / ENDURANCE_S * 100);
      if (battery > 70) warn.push("needs " + battery + "% of the battery");
      return { length: length, time: time, battery: battery, warn: warn, outside: outside };
    }
    /* the form the bridge takes */
    function toBridge() {
      var out = [];
      if (plan.speed) out.push({ cmd: "speed", speed: plan.speed });
      if (plan.takeoff) out.push({ cmd: "takeoff", alt: plan.takeoffAlt });
      plan.items.forEach(function (it) {
        if (it.cmd === "speed") return out.push({ cmd: "speed", speed: it.speed });
        if (it.cmd === "land") return out.push({ cmd: "land", lat: it.lat, lon: it.lon });
        out.push({ cmd: it.cmd, lat: it.lat, lon: it.lon, alt: it.alt, hold: it.hold || 0 });
      });
      var last = plan.items[plan.items.length - 1];
      if (plan.end === "rtl") out.push({ cmd: "rtl" });
      else if (plan.end === "land" && last && last.cmd !== "land") {
        var lp = plan.items.filter(positioned).pop();
        out.push(lp ? { cmd: "land", lat: lp.lat, lon: lp.lon } : { cmd: "land" });
      }
      return out;
    }
    /* back from the drone, or from a file */
    function fromItems(items, name) {
      var p = blank(name), skipped = 0, list = items.slice();
      while (list.length && list[0].cmd === "speed") { p.speed = list.shift().speed; }
      if (list.length && list[0].cmd === "takeoff") { p.takeoff = true; p.takeoffAlt = list.shift().alt || 20; } else p.takeoff = false;
      var last = list[list.length - 1];
      if (last && last.cmd === "rtl") { p.end = "rtl"; list.pop(); }
      else if (last && last.cmd === "land") { p.end = "land"; var lp = list.slice(0, -1).filter(positioned).pop();
        if (!positioned(last) || (lp && dist(lp, last) < 1)) list.pop(); else p.end = "hover"; }
      else p.end = "hover";
      list.forEach(function (it) {
        if (!TYPES[it.cmd]) { skipped++; return; }
        if (it.cmd !== "speed" && it.cmd !== "land" && !positioned(it)) { skipped++; return; }
        p.items.push({ id: uid(), cmd: it.cmd, lat: it.lat, lon: it.lon, alt: it.cmd === "land" ? 0 : clamp(it.alt || p.alt, 2, MAX_ALT), hold: it.hold || 0, speed: it.speed });
      });
      var alts = p.items.filter(function (i) { return i.cmd === "waypoint"; }).map(function (i) { return i.alt; });
      if (alts.length) p.alt = alts[0];
      return { plan: p, skipped: skipped };
    }

    /* ---------------------------------------------------------------- map */
    function markerIcon(it, n) {
      var cls = "mk-wp " + it.cmd + (it.id === sel ? " sel" : "") + (it._out ? " warn" : "");
      return L.divIcon({ className: cls, iconSize: [30, 30], iconAnchor: [15, 15], html: "<b>" + n + "</b><span class='sr'>" + esc(TYPES[it.cmd]) + " " + n + "</span>" });
    }
    function draw() {
      layers.group.clearLayers(); layers.markers = {};
      var pad = ctx.pad(), radius = (Payra.config && Payra.config.serviceRadiusM) || 1000, from = start();
      var line = from ? [[from.lat, from.lon]] : [];
      var n = 0;
      plan.items.forEach(function (it) {
        if (!positioned(it)) return;
        n++;
        it._out = pad && pad.lat != null && dist(pad, it) > radius;
        line.push([it.lat, it.lon]);
        var m = L.marker([it.lat, it.lon], { icon: markerIcon(it, n), draggable: open, keyboard: false, zIndexOffset: it.id === sel ? 600 : 400 });
        m.on("click", function () { select(it.id, true); });
        m.on("drag", function (e) { var ll = e.target.getLatLng(); it.lat = ll.lat; it.lon = ll.lng; redrawLines(); });
        m.on("dragend", function () { changed(); });
        m.bindTooltip(TYPES[it.cmd] + " " + n + (it.cmd !== "land" ? " · " + it.alt + " m" : ""), { direction: "top", offset: [0, -14] });
        m.addTo(layers.group);
        layers.markers[it.id] = m;
      });
      layers.line = L.polyline(line, { className: "path-plan", weight: 4, interactive: false }).addTo(layers.group);
      var last = line[line.length - 1];
      layers.endLine = L.polyline(plan.end === "rtl" && from && line.length > 1 ? [last, [from.lat, from.lon]] : [],
                                  { className: "path-plan-end", weight: 3, interactive: false }).addTo(layers.group);
      render();
    }
    function redrawLines() {
      var from = start(), line = from ? [[from.lat, from.lon]] : [];
      plan.items.forEach(function (it) { if (positioned(it)) line.push([it.lat, it.lon]); });
      layers.line.setLatLngs(line);
      if (plan.end === "rtl" && from && line.length > 1) layers.endLine.setLatLngs([line[line.length - 1], [from.lat, from.lon]]);
    }
    function onMapClick(e) {
      if (!open) return;
      if (drawing && !drawing.done) {
        drawing.poly.push({ lat: e.latlng.lat, lon: e.latlng.lng });
        return drawSurvey();
      }
      var it = { id: uid(), cmd: "waypoint", lat: e.latlng.lat, lon: e.latlng.lng, alt: plan.alt, hold: 0 };
      var at = sel ? plan.items.findIndex(function (x) { return x.id === sel; }) : -1;
      if (at >= 0 && at < plan.items.length - 1) plan.items.splice(at + 1, 0, it); else plan.items.push(it);
      sel = it.id;
      changed();
    }

    /* ---------------------------------------------------------------- survey drawing */
    function drawSurvey() {
      layers.survey.clearLayers();
      if (!drawing) return render();
      var ll = drawing.poly.map(function (p) { return [p.lat, p.lon]; });
      if (ll.length >= 2) L.polygon(ll, { className: "area-survey", weight: 2, interactive: false }).addTo(layers.survey);
      drawing.poly.forEach(function (p, i) {
        var m = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "mk-vertex", iconSize: [14, 14], iconAnchor: [7, 7], html: "<b></b>" }), draggable: true, keyboard: false });
        m.on("drag", function (e) { var q = e.target.getLatLng(); p.lat = q.lat; p.lon = q.lng; });
        m.on("dragend", drawSurvey);
        m.on("contextmenu", function () { drawing.poly.splice(i, 1); drawSurvey(); });
        m.addTo(layers.survey);
      });
      if (drawing.done) {
        drawing.result = survey(drawing.poly, drawing.opts);
        if (drawing.result.points.length) L.polyline(drawing.result.points.map(function (p) { return [p.lat, p.lon]; }), { className: "path-survey", weight: 3, interactive: false }).addTo(layers.survey);
      }
      render();
    }

    /* ---------------------------------------------------------------- the panel */
    function select(id, scroll) {
      sel = id;
      draw();
      var row = el.querySelector('[data-id="' + id + '"]');
      if (row && scroll) row.scrollIntoView({ block: "nearest" });
    }
    function flightLine() {
      if (!flight || flight.leg !== "plan") return { cls: "", text: dirty ? "Changes not yet sent to the drone." : "" };
      var s = flight.state, cls = { ready: "ok", complete: "ok", error: "bad", running: "ok", paused: "warn" }[s] || "";
      var text = flight.message + (s === "running" && flight.current ? " · item " + flight.current + " of " + flight.total : "");
      if (dirty && (s === "ready" || s === "complete")) { text = "Edited since it was sent. Send it again."; cls = "warn"; }
      return { cls: cls, text: text };
    }
    // The panel is rebuilt from scratch, so a rebuild must never land under the pilot's pointer or cursor:
    // telemetry-driven refreshes ("soft") wait while a button is pressed or a field is being edited, and
    // nothing is touched when the markup would come out the same.
    var shown = "", held = false, pressing = false;
    function editing() { var a = document.activeElement; return !!a && el.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName); }
    function flushHeld() { if (held && !pressing && !editing()) render(true); }
    el.addEventListener("pointerdown", function () { pressing = true; });
    window.addEventListener("pointerup", function () { if (pressing) { pressing = false; setTimeout(flushHeld, 0); } }, true);      // after the click lands
    window.addEventListener("pointercancel", function () { pressing = false; setTimeout(flushHeld, 0); }, true);
    el.addEventListener("focusout", function () { setTimeout(flushHeld, 0); });
    function render(soft) {
      if (!open) return;
      if (soft && (pressing || editing())) { held = true; return; }
      held = false;
      var st = stats(), can = ctx.can(), fl = flight && flight.leg === "plan" ? flight : null;
      var running = fl && (fl.state === "running" || fl.state === "paused"), ready = fl && fl.state === "ready" && !dirty;
      var busy = flight && ["uploading", "verifying", "starting"].indexOf(flight.state) >= 0;
      var line = flightLine(), n = 0;
      var nav = plan.items.filter(positioned).length;
      var surveyCard = "";
      if (drawing) {
        var r = drawing.result, o = drawing.opts;
        surveyCard = '<section class="survey" aria-label="Survey area"><h3>' + icon("poly") + (drawing.done ? "Survey grid" : "Draw the area") + "</h3>" +
          (drawing.done
            ? '<div class="grid3">' +
                '<label class="pl">Height m<input type="number" data-s="alt" min="5" max="61" step="1" value="' + o.alt + '"></label>' +
                '<label class="pl">Overlap %<input type="number" data-s="overlap" min="0" max="90" step="5" value="' + o.overlap + '"></label>' +
                '<label class="pl">Lanes °<input type="number" data-s="angle" min="0" max="179" step="1" value="' + Math.round(r ? r.angle : 0) + '"></label></div>' +
              "<p>" + (r && r.points.length ? r.lanes + " lanes " + Math.round(r.spacing) + " m apart · " + (r.area / 10000).toFixed(2) + " ha · " + km(r.length) + " of track · ≈ " + mins(r.length / plan.speed)
                                             : "The area is too small for this height and overlap.") + "</p>" +
              '<div class="mrow"><button type="button" class="btn ghost sm" data-p="survey-cancel">Cancel</button><button type="button" class="btn primary sm" data-p="survey-add"' + (r && r.points.length ? "" : " disabled") + ">Add " + (r ? r.points.length : 0) + " waypoints</button></div>"
            : "<p>Click the map around the area to survey; " + drawing.poly.length + " corner" + (drawing.poly.length === 1 ? "" : "s") + " so far. Drag a corner to move it, right-click it to remove it.</p>" +
              '<div class="mrow"><button type="button" class="btn ghost sm" data-p="survey-cancel">Cancel</button><button type="button" class="btn primary sm" data-p="survey-done"' + (drawing.poly.length >= 3 ? "" : " disabled") + ">Finish the area</button></div>") +
          "</section>";
      }
      var html =
        '<div class="pl-head">' +
          '<div class="pl-title"><input type="text" id="plName" value="' + esc(plan.name) + '" maxlength="60" aria-label="Mission name">' +
            '<button type="button" class="ib" data-p="survey" title="Survey an area" aria-label="Survey an area">' + icon("poly") + "</button>" +
            '<button type="button" class="ib del" data-p="clear" title="Clear the mission" aria-label="Clear the mission">' + icon("trash") + "</button>" +
            '<button type="button" class="ib" data-p="close" title="Close the planner" aria-label="Close the planner">' + icon("close") + "</button></div>" +
          '<div class="pl-stats"><span><b>' + nav + "</b> point" + (nav === 1 ? "" : "s") + "</span><span><b>" + km(st.length) + "</b></span><span>≈ <b>" + mins(st.time) + "</b></span>" +
            '<span class="' + (st.battery > 70 ? "warn" : "") + '"><b>' + st.battery + "%</b> battery</span>" +
            st.warn.filter(function (w) { return w.indexOf("battery") < 0; }).map(function (w) { return '<span class="warn">' + esc(w) + "</span>"; }).join("") + "</div>" +
          '<div class="pl-defaults">' +
            '<label class="pl">New point height<input type="number" id="plAlt" min="2" max="61" step="1" value="' + plan.alt + '"></label>' +
            '<label class="pl">Speed m/s<input type="number" id="plSpeed" min="1" max="15" step="0.5" value="' + plan.speed + '"></label>' +
            '<label class="pl">At the end<select id="plEnd"><option value="rtl"' + (plan.end === "rtl" ? " selected" : "") + '>Return home</option><option value="land"' + (plan.end === "land" ? " selected" : "") + '>Land at the last point</option><option value="hover"' + (plan.end === "hover" ? " selected" : "") + ">Hover at the last point</option></select></label></div>" +
          '<label class="pl-start"><input type="checkbox" id="plTakeoff"' + (plan.takeoff ? " checked" : "") + '> Take off first, to <input type="number" id="plTakeoffAlt" min="2" max="61" step="1" value="' + plan.takeoffAlt + '"' + (plan.takeoff ? "" : " disabled") + "> m</label>" +
        "</div>" +
        '<div class="pl-body">' + surveyCard +
          (plan.items.length ? '<ol class="items">' + plan.items.map(function (it, i) {
            var num = positioned(it) ? ++n : "·", prev = plan.items.slice(0, i).filter(positioned).pop();
            return '<li class="it' + (it.id === sel ? " sel" : "") + (it._out ? " bad" : "") + '" data-id="' + it.id + '">' +
              '<span class="n">' + num + "</span>" +
              '<div class="it-row"><select data-f="cmd" aria-label="Item ' + (i + 1) + ' type">' + Object.keys(TYPES).map(function (k) { return '<option value="' + k + '"' + (k === it.cmd ? " selected" : "") + ">" + TYPES[k] + "</option>"; }).join("") + "</select>" +
                (it.cmd === "speed" ? '<label>m/s<input type="number" data-f="speed" min="1" max="15" step="0.5" value="' + (it.speed || plan.speed) + '"></label>'
                  : (it.cmd !== "land" ? '<label>m<input type="number" data-f="alt" min="2" max="61" step="1" value="' + it.alt + '" aria-label="Height above home"></label>' : "") +
                    (it.cmd === "waypoint" || it.cmd === "loiter_time" ? '<label>s<input type="number" data-f="hold" min="0" max="600" step="1" value="' + (it.hold || 0) + '" aria-label="Wait, seconds"></label>' : "")) +
                '<button type="button" class="ib" data-p="up" aria-label="Move up"' + (i ? "" : " disabled") + ">" + icon("up-small") + "</button>" +
                '<button type="button" class="ib del" data-p="del" aria-label="Remove">' + icon("close") + "</button></div>" +
              (positioned(it) ? '<div class="pos">' + it.lat.toFixed(6) + ", " + it.lon.toFixed(6) + (prev ? " · " + km(dist(prev, it)) + " from " + (prev ? "the last" : "") : "") + "</div>" : '<div class="pos">' + (it.cmd === "land" ? "where the drone is" : "") + "</div>") +
              (it._out ? '<div class="warnline">Outside the delivery area</div>' : "") +
            "</li>";
          }).join("") + "</ol>"
          : '<p class="pl-hint"><b>Click the map</b> to add waypoints in order, or <b>survey an area</b> with the button above. Drag a point to move it. Open a saved mission from <b>Missions</b> in the top bar, or import a Mission Planner <b>.waypoints</b> file.</p>') +
        "</div>" +
        '<div class="pl-foot">' +
          '<div class="row">' +
            '<button type="button" class="btn blue" data-p="upload"' + (can.operator && can.linked && !busy && !running && nav ? "" : " disabled") + ">" + icon("upload") + "Send to drone</button>" +
            (running
              ? (fl.state === "running" ? '<button type="button" class="btn" data-p="pause"' + (can.control ? "" : " disabled") + ">" + icon("pause") + "Pause</button>"
                                         : '<button type="button" class="btn primary" data-p="resume"' + (can.control ? "" : " disabled") + ">" + icon("play") + "Resume</button>")
              : '<button type="button" class="btn primary" data-p="start"' + (ready && can.control ? "" : " disabled") + ">" + icon("play") + "Start</button>") +
          "</div>" +
          '<div class="row">' +
            '<button type="button" class="btn sm" data-p="download"' + (can.operator && can.linked && !busy ? "" : " disabled") + ">" + icon("download") + "Read from drone</button>" +
            '<button type="button" class="btn sm" data-p="save">' + icon("save") + "Save</button>" +
            '<button type="button" class="btn sm" data-p="export"' + (nav ? "" : " disabled") + ">" + icon("file") + ".waypoints</button>" +
          "</div>" +
          '<p class="pl-status ' + line.cls + '" role="status">' + esc(line.text || (ready ? "On the drone and checked. Ready to start." : !can.control ? "Take control to start a mission." : "")) + "</p>" +
        "</div>";
      if (html === shown && el.firstChild) return;
      shown = html;
      el.innerHTML = html;
    }

    /* ---------------------------------------------------------------- actions in the panel */
    function item(target) { var li = target.closest("[data-id]"); return li ? plan.items.find(function (x) { return x.id === li.dataset.id; }) : null; }
    el.addEventListener("click", function (e) {
      var b = e.target.closest("[data-p]");
      var row = e.target.closest("[data-id]");
      if (row && !b && !e.target.closest("input, select")) return select(row.dataset.id, false);
      if (!b || b.disabled) return;
      var it = item(b), i = it ? plan.items.indexOf(it) : -1;
      switch (b.dataset.p) {
        case "close": return setOpen(false);
        case "del": plan.items.splice(i, 1); if (sel === it.id) sel = null; return changed();
        case "up": if (i > 0) { plan.items.splice(i - 1, 0, plan.items.splice(i, 1)[0]); changed(); } return;
        case "clear":
          if (!plan.items.length) return;
          return ctx.ask("Clear this mission?", "All " + plan.items.length + " items are removed. Saved copies stay saved.", "Clear").then(function (yes) { if (yes) { plan.items = []; sel = null; changed(); } });
        case "survey":
          drawing = { poly: [], done: false, opts: { alt: plan.alt, overlap: 30, angle: null, fov: ctx.settings().fov } };
          return drawSurvey();
        case "survey-done": drawing.done = true; return drawSurvey();
        case "survey-cancel": drawing = null; return drawSurvey();
        case "survey-add":
          if (!drawing.result) return;
          drawing.result.points.forEach(function (p) { plan.items.push({ id: uid(), cmd: "waypoint", lat: p.lat, lon: p.lon, alt: drawing.opts.alt, hold: 0 }); });
          ctx.toast("Added " + drawing.result.points.length + " survey waypoints.", "ok");
          drawing = null; layers.survey.clearLayers();
          return changed();
        case "upload": return upload();
        case "start":
          return ctx.confirm({ title: "Start “" + plan.name + "”?", body: plan.takeoff ? "The drone arms and takes off by itself. Check the propellers are clear." : "The drone switches to AUTO and flies the mission from here.",
                               label: "Hold to start", run: function () { ctx.send({ cmd: "flight_start" }); } });
        case "pause": return ctx.send({ cmd: "flight_pause" });
        case "resume": return ctx.send({ cmd: "flight_resume" });
        case "download": return ctx.send({ cmd: "plan_download" });
        case "save": return save();
        case "export": return exportFile();
      }
    });
    el.addEventListener("change", function (e) {
      var t = e.target, it = item(t);
      if (t.id === "plName") { plan.name = t.value.trim() || "Mission"; return changed(); }
      if (t.id === "plAlt") { plan.alt = clamp(+t.value || 30, 2, MAX_ALT); return changed(); }
      if (t.id === "plSpeed") { plan.speed = clamp(+t.value || 8, 1, 15); return changed(); }
      if (t.id === "plEnd") { plan.end = t.value; return changed(); }
      if (t.id === "plTakeoff") { plan.takeoff = t.checked; return changed(); }
      if (t.id === "plTakeoffAlt") { plan.takeoffAlt = clamp(+t.value || 20, 2, MAX_ALT); return changed(); }
      if (t.dataset.s && drawing) {
        var v = +t.value;
        if (t.dataset.s === "alt") drawing.opts.alt = clamp(v || 30, 5, MAX_ALT);
        if (t.dataset.s === "overlap") drawing.opts.overlap = clamp(v || 0, 0, 90);
        if (t.dataset.s === "angle") drawing.opts.angle = ((v || 0) % 180 + 180) % 180;
        return drawSurvey();
      }
      if (!it || !t.dataset.f) return;
      if (t.dataset.f === "cmd") { it.cmd = t.value; if (it.cmd === "loiter_time" && !it.hold) it.hold = 10; if (it.cmd === "speed") it.speed = it.speed || plan.speed;
        if (it.cmd !== "speed" && !positioned(it)) { var s = start(); if (s) { it.lat = s.lat; it.lon = s.lon; } } }
      if (t.dataset.f === "alt") it.alt = clamp(+t.value || plan.alt, 2, MAX_ALT);
      if (t.dataset.f === "hold") it.hold = clamp(Math.round(+t.value || 0), 0, 600);
      if (t.dataset.f === "speed") it.speed = clamp(+t.value || plan.speed, 1, 15);
      changed();
    });

    function upload() {
      var items = toBridge();
      if (!items.some(function (i) { return i.lat != null || i.cmd === "rtl"; })) return ctx.toast("Add at least one point.", "warn");
      ctx.send({ cmd: "plan_upload", name: plan.name, items: items });
      dirty = false;
      keep();
    }
    function save() {
      var list = load("list"), copy = JSON.parse(JSON.stringify(plan));
      copy.savedAt = Date.now();
      list = list.filter(function (m) { return m.id !== plan.id; });
      list.unshift(copy);
      store(list.slice(0, 60));
      ctx.toast("Saved “" + plan.name + "”.", "ok");
    }

    /* ---------------------------------------------------------------- Mission Planner files (QGC WPL 110) */
    function exportFile() {
      var home = ctx.home() || start() || { lat: 0, lon: 0 }, rows = ["QGC WPL 110"], f6 = function (v) { return (+v || 0).toFixed(6); }, f8 = function (v) { return (+v || 0).toFixed(8); };
      rows.push([0, 1, 0, 16, 0, 0, 0, 0, f8(home.lat), f8(home.lon), f6(home.amsl || 0), 1].join("\t"));
      toBridge().forEach(function (it, i) {
        var p = [0, 0, 0, 0], lat = it.lat || 0, lon = it.lon || 0, alt = it.alt || 0;
        if (it.cmd === "waypoint" || it.cmd === "loiter_time") p[0] = it.hold || 0;
        if (it.cmd === "speed") { p = [1, it.speed, -1, 0]; alt = 0; }
        rows.push([i + 1, 0, 3, CMD[it.cmd], f6(p[0]), f6(p[1]), f6(p[2]), f6(p[3]), f8(lat), f8(lon), f6(alt), 1].join("\t"));
      });
      var blob = new Blob([rows.join("\r\n") + "\r\n"], { type: "text/plain" }), a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = (plan.name.replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "") || "mission") + ".waypoints";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      ctx.toast("Exported " + a.download + ". Mission Planner opens it with Load WP File.", "ok");
      return rows.join("\n");
    }
    function importText(text, filename) {
      var lines = String(text).split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
      if (!/^QGC WPL 1[01]0/.test(lines[0] || "")) { ctx.toast("That isn't a Mission Planner .waypoints file.", "bad"); return false; }
      var homeAlt = 0, items = [], warned = 0;
      lines.slice(1).forEach(function (l) {
        var c = l.split(/\s+/).map(Number);
        if (c.length < 12 || c.some(isNaN)) return;
        var idx = c[0], frame = c[2], cmd = c[3], kind = NAME[cmd], lat = c[8], lon = c[9], alt = c[10];
        if (idx === 0 && cmd === 16 && frame === 0) { homeAlt = alt; return; }
        if (frame === 0 || frame === 5) alt -= homeAlt;
        if (frame === 10 || frame === 11) warned++;
        if (!kind) return items.push({ cmd: "other", id: cmd });
        var it = { cmd: kind };
        if (lat || lon) { it.lat = lat; it.lon = lon; }
        if (kind === "speed") it.speed = c[5];
        else if (kind !== "rtl") it.alt = Math.round(alt * 10) / 10;
        if (kind === "waypoint" || kind === "loiter_time") it.hold = c[4];
        items.push(it);
      });
      var r = fromItems(items, (filename || "Imported").replace(/\.(waypoints|txt|mission)$/i, ""));
      replace(r.plan, "Imported " + r.plan.items.length + " items" + (r.skipped ? "; skipped " + r.skipped + " this planner doesn't handle" : "") + (warned ? "; terrain heights read as heights above home" : "") + ".");
      return true;
    }
    function replace(p, message, clean) {
      var go = function () { plan = p; sel = null; dirty = !clean; keep(); setOpen(true); fit(); if (message) ctx.toast(message, "ok"); };
      if (plan.items.length && dirty) return ctx.ask("Replace the mission you're editing?", "“" + plan.name + "” has changes that weren't saved.", "Replace").then(function (yes) { if (yes) go(); });
      go();
    }
    function fit() {
      var pts = plan.items.filter(positioned).map(function (i) { return [i.lat, i.lon]; });
      if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [80, 80], maxZoom: 18 });
    }

    /* ---------------------------------------------------------------- the Missions menu in the top bar */
    function thumb(p) {
      var pts = p.items.filter(positioned);
      if (pts.length < 1) return '<span class="thumb"></span>';
      var la = pts.map(function (x) { return x.lat; }), lo = pts.map(function (x) { return x.lon; });
      var minLa = Math.min.apply(null, la), maxLa = Math.max.apply(null, la), minLo = Math.min.apply(null, lo), maxLo = Math.max.apply(null, lo);
      var w = Math.max((maxLo - minLo) * Math.cos(minLa * RAD), 1e-6), h = Math.max(maxLa - minLa, 1e-6), k = Math.min(80 / w, 44 / h);
      var xy = pts.map(function (x) { return [(6 + ((x.lon - minLo) * Math.cos(minLa * RAD)) * k + (80 - w * k) / 2).toFixed(1), (50 - (x.lat - minLa) * k - (44 - h * k) / 2).toFixed(1)]; });
      return '<span class="thumb"><svg viewBox="0 0 92 56" aria-hidden="true"><polyline class="t-path" points="' + xy.map(function (q) { return q.join(","); }).join(" ") + '"/>' +
        '<circle class="t-start" cx="' + xy[0][0] + '" cy="' + xy[0][1] + '" r="3"/></svg></span>';
    }
    function renderLibrary(menu, close) {
      var list = load("list"), q = (menu.dataset.q || "").toLowerCase();
      var rows = list.filter(function (m) { return !q || m.name.toLowerCase().indexOf(q) >= 0; });
      menu.innerHTML = '<label class="msearch">' + icon("search") + '<input type="search" placeholder="Search missions…" aria-label="Search missions" value="' + esc(menu.dataset.q || "") + '"></label>' +
        (rows.length ? rows.map(function (m) {
          var s = 0, pts = m.items.filter(positioned);
          for (var i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]);
          return '<div class="mi" role="menuitem" tabindex="0" data-lib="' + m.id + '">' + thumb(m) + '<span class="grow"><b>' + esc(m.name) + "</b><small>" + pts.length + " points · " + km(s) +
            "</small></span>" + '<button type="button" class="x" data-libdel="' + m.id + '" aria-label="Delete ' + esc(m.name) + '">' + icon("trash") + "</button></div>";
        }).join("") : '<p class="empty">' + (list.length ? "No mission matches." : "No saved missions yet. Plan one and press Save.") + "</p>") +
        '<div class="mrow"><button type="button" class="btn sm" data-libact="new">' + icon("plus") + "New mission</button>" +
        '<button type="button" class="btn sm" data-libact="import">' + icon("file") + "Import .waypoints</button></div>";
      var input = menu.querySelector("input");
      input.addEventListener("input", function () { menu.dataset.q = input.value; renderLibrary(menu, close); var i2 = menu.querySelector("input"); i2.focus(); i2.setSelectionRange(i2.value.length, i2.value.length); });
      menu.onclick = function (e) {
        var del = e.target.closest("[data-libdel]"), row = e.target.closest("[data-lib]"), act = e.target.closest("[data-libact]");
        if (del) { e.stopPropagation(); store(load("list").filter(function (m) { return m.id !== del.dataset.libdel; })); return renderLibrary(menu, close); }
        if (row) { var m = load("list").find(function (x) { return x.id === row.dataset.lib; }); close(); if (m) replace(JSON.parse(JSON.stringify(m)), "Opened “" + m.name + "”.", true); return; }
        if (act && act.dataset.libact === "new") { close(); return replace(blank(), null); }
        if (act && act.dataset.libact === "import") { close(); document.getElementById("fileIn").click(); }
      };
      menu.onkeydown = function (e) { if (e.key === "Enter" && e.target.dataset.lib) e.target.click(); };
    }
    document.getElementById("fileIn").addEventListener("change", function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      f.text().then(function (t) { importText(t, f.name); e.target.value = ""; });
    });

    /* ---------------------------------------------------------------- opening, and news from the bridge */
    function setOpen(v) {
      open = !!v;
      el.hidden = !open;
      document.body.classList.toggle("planning", open);
      if (open) { layers.group.addTo(map); layers.survey.addTo(map); draw(); }
      else { map.removeLayer(layers.group); map.removeLayer(layers.survey); drawing = null; layers.survey.clearLayers(); }
      ctx.onOpen(open);
    }
    map.on("click", onMapClick);

    return {
      isOpen: function () { return open; },
      setOpen: setOpen,
      toggle: function () { setOpen(!open); },
      refresh: function () { if (open) render(true); },
      onFlight: function (f) { flight = f; if (open) render(true); },
      onDownload: function (msg) {
        var r = fromItems(msg.items || [], "From the drone");
        replace(r.plan, "Read " + (msg.items || []).length + " items from the drone" + (r.skipped ? "; skipped " + r.skipped + " this planner doesn't handle" : "") + ".", true);
      },
      addPoint: function (lat, lon) { setOpen(true); onMapClick({ latlng: { lat: lat, lng: lon } }); },
      renderLibrary: renderLibrary,
      importText: importText,
      exportText: function () { return exportFile(); },
      plan: function () { return plan; },
      toBridge: toBridge,
      surveyPreview: function (poly, opts) { return survey(poly, opts); }
    };
  }

  window.Payra = window.Payra || {};
  Payra.planner = { create: create, survey: survey };
})();
