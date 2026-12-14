/* Payra operator console. Everything it knows arrives over one WebSocket from payra_bridge.py:
     state    the drone, five times a second (anyone may watch)
     orders   the order list             (operator key needed, as for everything below)
     flight   the flight plan on the drone: uploading, checked, flying, arrived
     alert(s) anti-theft reports, with photographs
     text     messages from the drone and the bridge
   and everything it does is a small JSON command sent back the same way. */
(function () {
  "use strict";
  const P = window.Payra, U = P.ui, M = P.maps, S = P.store;
  const { esc, icon } = U;
  const $ = (id) => document.getElementById(id);

  const STAGE = {
    placed: "New order", accepted: "Accepted: the kitchen is packing it", waiting: "Loaded: waiting for the customer at the marker",
    to_customer: "Flying to the customer", at_customer: "Holding above the customer", lowering: "Lowering the box",
    released: "Food released", returning: "Returning to the restaurant", done: "Delivered", cancelled: "Cancelled",
    missed: "Not received"
  };
  /* Every restaurant keeps its own drones on a pad: a delivery takes off from the restaurant, holds over
     the customer while the box goes down, and flies back to the same pad. */
  const ORDERED = ["placed", "accepted", "waiting", "to_customer", "at_customer", "lowering", "released", "returning", "done"];
  const LEG = { deliver: "to the customer", return: "back to the restaurant" };
  const ALERT_KIND = { tether_pull: "Tether pulled: rope cut" };

  const X = {
    ws: null, wsPort: 8765, retry: 1000, key: null, operator: false,
    state: {}, orders: null, alerts: null, flight: { state: "idle", message: "" }, selected: null,
    log: [], holding: null, holdTimer: 0, deliverySig: "", follow: false, served: location.protocol.startsWith("http")
  };
  try { X.key = sessionStorage.getItem("payra.operatorKey"); } catch (e) { /* private mode */ }

  /* ------------------------------------------------------------------ the bridge */
  function send(cmd) {
    if (X.ws && X.ws.readyState === 1) X.ws.send(JSON.stringify(cmd));
  }
  function connect() {
    const host = location.hostname || "127.0.0.1";
    const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + host + ":" + X.wsPort);
    X.ws = ws;
    ws.onopen = () => { X.retry = 1000; if (X.key) send({ cmd: "auth", token: X.key }); paintLink(); };
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (err) { return; } if (m && handlers[m.type]) handlers[m.type](m); };
    ws.onclose = () => {
      X.operator = false; X.state = {}; paintLink(); paintKey(); renderAll();
      setTimeout(connect, X.retry);
      X.retry = Math.min(8000, X.retry * 1.6);
    };
    ws.onerror = () => ws.close();
  }
  const handlers = {
    hello: (m) => { X.hello = m; },
    auth: (m) => {
      X.operator = !!m.ok;
      if (m.ok) { try { sessionStorage.setItem("payra.operatorKey", X.key); } catch (e) { /* stays for this page only */ } if ($("keyDlg").open) $("keyDlg").close(); }
      else if (m.attempt) {
        X.key = null;
        try { sessionStorage.removeItem("payra.operatorKey"); } catch (e) { /* nothing stored */ }
        $("keyErr").textContent = "That isn't the operator key." + (m.left > 0 ? " " + m.left + " more tries before the bridge hangs up." : "");
        if (!$("keyDlg").open) $("keyDlg").showModal();
      } else if (m.logout) { X.orders = X.alerts = null; }
      paintKey(); renderAll();
    },
    state: (m) => { X.state = m; paintLink(); paintDrone(); paintMap(); renderDelivery(false); },
    orders: (m) => {
      X.orders = m.orders;
      const open = (o) => o.stage !== "done" && o.stage !== "cancelled" && o.stage !== "missed";
      if (!X.orders.some((o) => o.id === X.selected)) X.selected = (X.orders.find(open) || X.orders[0] || {}).id || null;
      renderOrders(); renderDelivery(true); paintOrderOnMap(true);
    },
    flight: (m) => { X.flight = m; renderDelivery(true); },
    alerts: (m) => { X.alerts = m.alerts; renderAlerts(); paintAlertsOnMap(); },
    alert: (m) => {
      const known = (X.alerts || []).some((a) => a.id === m.alert.id);
      X.alerts = [m.alert].concat((X.alerts || []).filter((a) => a.id !== m.alert.id));
      renderAlerts(); paintAlertsOnMap();
      if (!known) U.toast("Alert: " + (ALERT_KIND[m.alert.kind] || m.alert.kind) + ". Photos follow.", "warn");
      if ($("alertDlg").open && $("alertDlg").dataset.id === m.alert.id) showAlert(m.alert.id);
    },
    text: (m) => {
      X.log.unshift({ t: m.t ? m.t * 1000 : Date.now(), level: m.level || "info", text: m.text });
      X.log.length = Math.min(X.log.length, 40);
      renderLog();
      if (m.level === "warn" || m.level === "critical") U.toast(m.text, "warn");
    }
  };

  /* ------------------------------------------------------------------ small facts */
  const st = () => X.state;
  const linked = () => st().hb_age != null && st().hb_age < 3 && st().link && st().link.state === "connected";
  const order = () => (X.orders || []).find((o) => o.id === X.selected) || null;
  const num = (v, d) => (v == null ? "–" : Number(v).toFixed(d));
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const metres = (a, b) => {
    const x = (b.lng - a.lng) * Math.PI / 180 * Math.cos((a.lat + b.lat) / 2 * Math.PI / 180), y = (b.lat - a.lat) * Math.PI / 180;
    return Math.hypot(x, y) * 6371000;
  };
  const dronePt = () => (st().lat == null ? null : { lat: st().lat, lng: st().lon });
  const padPt = () => (st().pad && st().pad.lat != null ? { lat: st().pad.lat, lng: st().pad.lon } : null);   // the drone's pad at its restaurant
  const padRadius = () => (X.hello && X.hello.limits && X.hello.limits.pad_radius) || 30;   // the bridge's --pad-radius
  const awayFromRestaurant = (o) => {                  // metres between the drone on the ground and the order's restaurant
    const d = dronePt();
    return d && o && o.rest ? metres(d, { lat: o.rest.lat, lng: o.rest.lng }) : null;
  };

  /* ------------------------------------------------------------------ top bar */
  function paintLink() {
    const chip = $("linkChip"), s = st();
    if (!X.served) { chip.className = "link-chip bad"; chip.textContent = "Open this page through the bridge: http://localhost:8080"; return; }
    if (!X.ws || X.ws.readyState !== 1) { chip.className = "link-chip bad"; chip.textContent = "Bridge not reachable. Is payra_bridge.py running?"; return; }
    if (linked()) { chip.className = "link-chip ok"; chip.textContent = "Drone connected · " + (s.autopilot || "autopilot") + " · " + (s.link.label || ""); }
    else { chip.className = "link-chip"; chip.textContent = "Looking for the drone" + (s.link && s.link.label ? " on " + s.link.label : "") + "…"; }
  }
  function paintKey() {
    const b = $("keyBtn");
    b.innerHTML = X.operator ? 'Operator<span class="wide"> · sign out</span>' : "View only";
    b.classList.toggle("unlocked", X.operator);
    b.setAttribute("aria-label", X.operator ? "Signed in as operator. Sign out." : "View only. Enter the operator key to use controls.");
  }

  /* ------------------------------------------------------------------ drone card */
  function paintDrone() {
    const s = st(), live = linked();
    const mode = $("dMode"), armed = $("dArmed");
    mode.textContent = live ? (s.mode || "Unknown") : "No contact";
    mode.className = "pill" + (live ? " live" : "");
    armed.textContent = !live ? "–" : s.flying ? "Flying" : s.armed ? "Armed" : "Disarmed";
    armed.className = "pill" + (live && s.flying ? " ok" : live && s.armed ? " live" : "");
    $("dBatt").textContent = num(s.battery_pct, 0);
    $("dVolt").textContent = s.voltage_v == null ? "" : "· " + num(s.voltage_v, 1) + " V";
    $("dAlt").textContent = num(s.alt_m, 1);
    $("dSpd").textContent = num(s.groundspeed_mps, 1);
    $("dSats").textContent = s.satellites == null ? "–" : s.satellites;
    $("dTether").textContent = num(s.tether_m, 1);
    $("dTension").textContent = num(s.tension_kg, 1);
    $("dLink").textContent = num(s.hb_age, 1);
    const d = dronePt(), h = padPt();
    $("dHome").textContent = d && h ? U.dist(metres(d, h)) : "–";
    if (view3d && view3d.ok) {
      const cl = Math.cos((s.lat || 0) * Math.PI / 180);
      view3d.set({ roll: live ? s.roll_deg || 0 : 0, pitch: live ? s.pitch_deg || 0 : 0, heading: s.heading_deg || 0, alt: live ? Math.max(0, s.alt_m || 0) : 0,
                   armed: live && !!s.armed, throttle: s.throttle || 0, tether: s.tether_m || 0,
                   vn: live ? s.vn || 0 : 0, ve: live ? s.ve || 0 : 0, vd: live ? s.vd || 0 : 0,
                   n: d && h ? (d.lat - h.lat) * 111195 : null, e: d && h ? (d.lng - h.lng) * 111195 * cl : null });
    }
    document.querySelectorAll("[data-needs]").forEach((b) => {
      const need = b.dataset.needs;
      b.disabled = !X.operator || !live || (need === "flying" ? !s.flying : !(s.armed && !s.flying));
    });
  }

  /* The drone in 3D (the team's Gazebo model). Rebuilt when the theme changes, so its ground and sky match. */
  let view3d = null;
  function make3d() {
    if (view3d) view3d.dispose();
    const box = $("ops3d"), dark = document.documentElement.getAttribute("data-theme") === "dark";
    view3d = P.drone3d ? P.drone3d.create(box, { pad: "pad", light: !dark, fog: dark ? 0x0a111c : 0xe9eef5 }) : null;
    if (view3d) view3d.ready.then((ok) => { if (ok) { box.hidden = false; paintDrone(); } }, () => { view3d = null; });
  }

  /* ------------------------------------------------------------------ delivery card */
  function flightFor(o) { return X.flight && X.flight.order === o.id ? X.flight : null; }
  function winchBlock(text) {
    const tw = st().twin, px4 = st().autopilot === "PX4" && !(tw && tw.controls && tw.controls.includes("winch"));
    return `<div class="winch"><p>${px4 ? "On PX4 the winch is not driven from here; use the RC transmitter." : esc(text)}</p>
      <div class="winch-row">
        <button type="button" class="btn" data-hold="lower"${px4 ? " disabled" : ""}>${icon("download")}Hold to lower</button>
        <button type="button" class="btn" data-hold="raise"${px4 ? " disabled" : ""}>${icon("back")}Hold to raise</button>
      </div></div>`;
  }
  /* What is left of the customer's hand-off window, as m:ss. */
  function windowLeft(o) {
    const left = Math.max(0, Math.round((o.window ? o.window.ends : 0) - Date.now() / 1000));
    return Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
  }
  setInterval(() => {
    const b = document.querySelector("#deliveryCard [data-ends]"), o = order();
    if (b && o) b.textContent = windowLeft(o);
  }, 1000);
  function deliveryBody(o) {
    const s = st(), f = flightFor(o), fs = f ? f.state : "idle", live = linked();
    const busy = fs === "uploading" || fs === "verifying" || fs === "starting";
    const upload = (leg, label) => `<button type="button" class="btn navy" data-act="upload" data-leg="${leg}"${!live || busy ? " disabled" : ""}>${icon("route")}${label}</button>`;
    const start = (leg) => `<button type="button" class="btn cta" data-act="start" data-leg="${leg}"${!live ? " disabled" : ""}>${icon("drone")}Start the flight ${LEG[leg]}</button>`;
    const stage = (to, label, cls) => `<button type="button" class="btn ${cls || ""}" data-act="stage" data-stage="${to}">${label}</button>`;
    const pause = fs === "running" ? `<button type="button" class="btn" data-act="pause">Pause the flight</button>`
      : fs === "paused" ? `<button type="button" class="btn cta" data-act="resume">Resume the flight</button>` : "";
    const ready = (leg) => f && f.leg === leg && fs === "ready";
    let actions = "", extra = "";
    switch (o.stage) {
      case "placed": actions = stage("accepted", "Accept the order", "cta") + stage("cancelled", "Reject", "danger"); break;
      case "accepted": {
        const away = awayFromRestaurant(o);
        if (away != null && away > padRadius() && !s.flying)
          extra = `<div class="blockers"><span>The drone is ${U.dist(away)} from ${esc(o.rest.name)}. A delivery starts on the restaurant's pad: bring a drone there first.</span></div>`;
        actions = ready("deliver") ? start("deliver") + upload("deliver", "Send the plan again")
          : upload("deliver", "Food is loaded: send flight plan to the customer") + stage("cancelled", "Cancel order", "danger");
        break;
      }
      /* The food is loaded and the flight is on the drone. It starts by itself when the customer presses
         "I'm at my marker" on the site; Start is the fallback if it can't (a blocker, a lost link). */
      case "waiting":
        extra = `<p class="countdown">${o.hereAt ? "The customer is at the marker." : `Time left for the customer: <b data-ends="${o.window ? o.window.ends : 0}">${windowLeft(o)}</b>`}</p>`;
        actions = (ready("deliver") ? start("deliver") : upload("deliver", "Send the flight plan again")) + stage("cancelled", "Cancel order", "danger");
        break;
      case "to_customer": case "returning": actions = pause; break;
      case "at_customer":
        extra = winchBlock("The winch runs only while a button is held down. Lower the box onto the marker.");
        actions = stage("lowering", "The box is going down") ; break;
      case "lowering":
        extra = winchBlock("Lower until the box rests on the marker, then confirm the release.");
        actions = stage("released", "Food released", "cta"); break;
      case "released":
        extra = winchBlock("Raise the empty box all the way before flying back.");
        actions = ready("return") ? start("return") + upload("return", "Send the plan again") : upload("return", "Send flight plan: back to the restaurant"); break;
      case "done": actions = ""; break;
      case "cancelled": actions = ""; break;
      case "missed": actions = f ? `<button type="button" class="btn" data-act="clear">Clear the flight from the drone</button>` : ""; break;
    }
    const msg = f ? f.message : o.stage === "done" ? "Delivered, and the drone is back on " + o.rest.name + "'s pad." : o.stage === "cancelled" ? "This order was cancelled."
      : o.stage === "accepted" ? "When " + o.rest.name + " has locked the food into the drone's box, send the flight plan." : "";
    const why = o.stage === "waiting" ? (o.hereAt ? "If the drone hasn't taken off, the log says why: start it here."
        : "The drone stays on the pad. It takes off by itself when the customer presses \u201cI'm at my marker\u201d.")
      : o.stage === "missed" ? "Nobody came to the marker in time, so the drone never left. Take the food off the drone. Refund the food only: the delivery fee is kept." : "";
    const blockers = f && fs === "ready" && f.blockers && f.blockers.length ? `<div class="blockers">${f.blockers.map((b) => `<span>${esc(b)}</span>`).join("")}</div>` : "";
    const at = ORDERED.indexOf(o.stage);
    return `
      <div class="del-steps" aria-hidden="true">${ORDERED.slice(1, -1).map((k, i) => `<i class="${at > i + 1 ? "done" : at === i + 1 ? "now" : ""}"></i>`).join("")}</div>
      <p class="del-stage">${esc(STAGE[o.stage])}</p>
      <p class="del-msg${fs === "error" ? " bad" : ""}">${esc(msg)}</p>
      ${why ? `<p class="del-msg">${esc(why)}</p>` : ""}
      ${blockers}${extra}
      <div class="del-actions">${X.operator ? actions : ""}</div>`;
  }
  function renderDelivery(force) {
    const card = $("deliveryCard"), o = order(), s = st(), f = o && flightFor(o);
    if (X.holding) return;                               // never redraw a button that is being held down
    const sig = JSON.stringify([X.operator, o && o.id, o && o.stage, o && !!o.hereAt, f && [f.state, f.message, f.leg, f.blockers], linked(), s.flying, s.armed, s.autopilot,
                              o && o.stage === "accepted" ? Math.round((awayFromRestaurant(o) || 0) / 10) : 0]);
    if (!force && sig === X.deliverySig) return;
    X.deliverySig = sig;
    if (!X.operator) { card.innerHTML = `<h2>Delivery</h2><p class="locked">Sign in with the operator key to see orders and fly deliveries.<br><button type="button" class="btn cta sm" data-act="key">Enter the operator key</button></p>`; return; }
    if (!o) { card.innerHTML = `<h2>Delivery</h2><p class="locked">No order selected. New orders from the <a href="../customer/" target="_blank" rel="noopener">customer site</a> appear below.</p>`; return; }
    const hover = (f && f.hover_alt) || null, roof = o.drop.spot === "rooftop" || o.drop.spot === "balcony";
    const storeys = roof ? Number(o.drop.storeys != null ? o.drop.storeys : o.drop.floor) || 0 : 0;   // floor: orders from before
    card.innerHTML = `
      <h2>Delivery <span class="pill">${esc(o.id)}</span></h2>
      <div class="del-head">
        <p class="route">${esc(o.rest.name)} &rarr; ${esc(o.drop.line || "drop spot")}</p>
        <p class="dim">${o.items.map((i) => i.qty + " × " + esc(i.name)).join(", ")}</p>
        <div class="del-facts">
          <span>Marker <b>ID ${o.markerId}</b></span>
          <span>Box <b>${U.grams(o.grams)}</b></span>
          <span>${esc(P.config.dropSpots[o.drop.spot] || (o.drop.spot === "balcony" ? "Balcony" : "Drop spot"))}${storeys ? ", <b>" + storeys + "</b> storeys up" : ""}</span>
          ${hover ? `<span>Hover at <b>${hover.toFixed(0)} m</b></span>` : ""}
          <span>Pin set by <b>${esc({ gps: "GPS" + (o.drop.accuracy ? " ±" + o.drop.accuracy + " m" : ""), pin: "hand", coords: "coordinates" }[o.drop.source] || "customer")}</b></span>
          ${o.customer ? `<span>${esc(o.customer)}${o.phone ? " · " + esc(o.phone) : ""}</span>` : ""}
        </div>
        ${o.drop.note ? `<p class="dim">Note: ${esc(o.drop.note)}</p>` : ""}
      </div>
      ${deliveryBody(o)}`;
  }

  /* ------------------------------------------------------------------ orders, alerts, log */
  function renderOrders() {
    const card = $("ordersCard");
    if (!X.operator || !X.orders) { card.innerHTML = `<h2>Orders</h2><p class="locked">Locked.</p>`; return; }
    card.innerHTML = `<h2>Orders <span class="pill">${X.orders.length}</span></h2>` + (X.orders.length
      ? `<div class="ops-orders">${X.orders.map((o) => `
          <button type="button" class="ops-order" data-act="select" data-id="${esc(o.id)}" aria-pressed="${o.id === X.selected}">
            <b>${esc(o.rest.name)}</b><small>${esc(o.id)} · ${esc(U.when(o.placedAt * 1000))}</small>
            <span class="pill ${o.stage === "done" ? "ok" : o.stage === "cancelled" || o.stage === "missed" ? "bad" : "live"}">${esc(STAGE[o.stage])}</span>
          </button>`).join("")}</div>`
      : `<p class="locked">No orders yet. Place one on the <a href="../customer/" target="_blank" rel="noopener">customer site</a> served by this bridge and it appears here.</p>`);
  }
  function renderAlerts() {
    const card = $("alertsCard"), list = X.operator && X.alerts ? X.alerts : [];
    const fresh = list.filter((a) => !a.acknowledged);
    card.hidden = !list.length;
    card.className = "card alert-card" + (fresh.length ? "" : " calm");
    document.title = (fresh.length ? "(" + fresh.length + ") ALERT · " : "") + "Payra Operations";
    card.innerHTML = `<h2>${fresh.length ? icon("alert") + "Anti-theft alert" + (fresh.length > 1 ? "s" : "") : "Alerts"}</h2>` + list.slice(0, 5).map((a) => `
      <div class="ops-alert${a.acknowledged ? "" : " new"}">
        <b>${esc(ALERT_KIND[a.kind] || a.kind)}</b>
        <small>${esc(U.when(a.at * 1000))}${a.order ? " · order " + esc(a.order) : ""} · ${a.photos.length ? a.photos.length + " photos" : "photos not yet received"}${a.people != null ? " · " + a.people + (a.people === 1 ? " person" : " people") + " seen" : ""}</small>
        <button type="button" class="btn sm ${a.acknowledged ? "" : "cta"}" data-act="view-alert" data-id="${esc(a.id)}">${a.acknowledged ? "View" : "Open"}</button>
      </div>`).join("");
  }
  function renderLog() {
    $("log").innerHTML = X.log.length ? X.log.map((l) => `<li class="${esc(l.level)}"><time>${esc(clock(l.t))}</time><span>${esc(l.text)}</span></li>`).join("")
      : `<li class="dim">Nothing yet.</li>`;
  }
  function renderAll() { paintDrone(); renderDelivery(true); renderOrders(); renderAlerts(); renderLog(); paintOrderOnMap(false); paintAlertsOnMap(); }

  /* The photographs need the operator key, so they are fetched with it rather than linked. */
  async function showAlert(id) {
    const a = (X.alerts || []).find((x) => x.id === id), d = $("alertDlg");
    if (!a) return;
    d.dataset.id = id;
    d.innerHTML = `<div class="inner">
      <h2 id="alertTitle">${esc(ALERT_KIND[a.kind] || a.kind)}</h2>
      <dl class="alert-facts">
        <div><dt>When</dt><dd>${esc(new Date(a.at * 1000).toLocaleString())}</dd></div>
        <div><dt>Where</dt><dd>${a.lat == null ? "unknown" : a.lat.toFixed(6) + ", " + a.lon.toFixed(6)}</dd></div>
        <div><dt>Rope tension</dt><dd>${a.tension_kg == null ? "not reported" : a.tension_kg + " kg"}</dd></div>
        <div><dt>Order</dt><dd>${esc(a.order || "none in flight")}</dd></div>
        <div><dt>People seen</dt><dd>${a.people == null ? (a.photos.length ? "the drone is still looking" : "not yet known") : a.people}</dd></div>
      </dl>
      ${a.note ? `<p class="dim">${esc(a.note)}</p>` : ""}
      ${(a.evidence || []).length ? `<h3 class="alert-sub">Faces and heads, clearest first</h3>
      <div class="alert-photos crops" id="alertCrops">${a.evidence.map(() => `<figure><div class="ph">Loading…</div></figure>`).join("")}</div>` : ""}
      ${a.photos.length ? `<h3 class="alert-sub">Photographs</h3>` : ""}
      <div class="alert-photos" id="alertPhotos">${a.photos.length ? a.photos.map((_, i) => `<figure><div class="ph">Loading…</div>${photoCaption(a, i)}</figure>`).join("") : `<div class="ph">The drone has not sent photographs yet.</div>`}</div>
      <div class="modal-actions">
        <button type="button" class="btn" data-act="close-alert">Close</button>
        ${a.acknowledged ? `<span class="fine ok">${icon("check")}Acknowledged ${esc(U.when(a.acknowledged * 1000))}</span>`
          : `<button type="button" class="btn cta" data-act="ack-alert" data-id="${esc(a.id)}">Acknowledge</button>`}
      </div></div>`;
    if (!d.open) d.showModal();
    loadImages(a, a.photos, d.querySelectorAll("#alertPhotos .ph"), "Photograph");
    loadImages(a, a.evidence || [], d.querySelectorAll("#alertCrops .ph"), "Face or head crop");
  }
  function loadImages(a, names, slots, what) {
    names.forEach(async (name, i) => {
      try {
        const r = await fetch("/api/alerts/" + encodeURIComponent(a.id) + "/" + encodeURIComponent(name), { headers: { "X-Operator-Key": X.key || "" } });
        if (!r.ok) throw new Error(r.status);
        const img = new Image();
        img.alt = what + " " + (i + 1) + " from the drone's camera";
        img.src = URL.createObjectURL(await r.blob());
        img.title = "Open full size";
        img.addEventListener("click", () => window.open(img.src, "_blank", "noopener"));
        if (slots[i] && slots[i].isConnected) slots[i].replaceWith(img);
      } catch (err) { if (slots[i]) slots[i].textContent = "Could not load this image."; }
    });
  }
  /* Each photograph's own time (from the drone's GPS clock) and whether it was taken before the cut. */
  function photoCaption(a, i) {
    const p = (a.photo_info || [])[i];
    if (!p || p.t == null) return "";
    return `<figcaption>${esc(new Date(p.t * 1000).toLocaleTimeString())}${p.before ? " · before the cut" : ""}</figcaption>`;
  }

  /* ------------------------------------------------------------------ map */
  const map = M.create("opsMap", "operator", "street");
  map.setView([P.config.area.lat, P.config.area.lng], 16);
  const layer = { order: L.layerGroup().addTo(map), alerts: L.layerGroup().addTo(map), trail: L.polyline([], { className: "path-flown", weight: 4, interactive: false }).addTo(map) };
  let padMk = null, droneMk = null, droneRot = null, fitted = "";
  function droneIcon() {
    let arms = "", rotors = "";
    for (let k = 0; k < 6; k++) {
      const a = 60 * k * Math.PI / 180, x = 24 + 16 * Math.sin(a), y = 24 - 16 * Math.cos(a);
      arms += "M24 24L" + x.toFixed(1) + " " + y.toFixed(1);
      rotors += `<circle class="dr-rotor" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5.6"/>`;
    }
    return L.divIcon({ className: "mk-drone", iconSize: [52, 52], iconAnchor: [26, 26],
      html: `<div class="dr-rot"><svg viewBox="0 0 48 48" aria-hidden="true"><path class="dr-arm" d="${arms}"/>${rotors}<circle class="dr-body" cx="24" cy="24" r="6.5"/><path class="dr-nose" d="M24 11.5l3.6 6.5h-7.2z"/></svg></div><span class="sr">The drone</span>` });
  }
  function paintMap() {
    const d = dronePt(), h = padPt();
    if (h) {
      if (!padMk) padMk = L.marker([h.lat, h.lng], { icon: M.placeIcon("pad", "home", "The drone's pad"), keyboard: false }).addTo(map).bindTooltip("The drone's pad, at its restaurant");
      else padMk.setLatLng([h.lat, h.lng]);
    }
    if (d) {
      if (!droneMk) {
        droneMk = L.marker([d.lat, d.lng], { icon: droneIcon(), keyboard: false, interactive: false, zIndexOffset: 1000 }).addTo(map);
        droneRot = droneMk.getElement().querySelector(".dr-rot");
        fit();
      }
      droneMk.setLatLng([d.lat, d.lng]);
      droneRot.style.transform = "rotate(" + (st().heading_deg || 0).toFixed(1) + "deg)";
      droneMk.getElement().classList.toggle("air", !!st().flying);
      const pts = layer.trail.getLatLngs(), last = pts[pts.length - 1];
      if (st().flying && (!last || metres({ lat: last.lat, lng: last.lng }, d) > 3)) { layer.trail.addLatLng([d.lat, d.lng]); if (pts.length > 600) layer.trail.setLatLngs(pts.slice(-500)); }
      if (X.follow) map.panTo([d.lat, d.lng], { animate: false });
    }
  }
  function paintOrderOnMap(refit) {
    layer.order.clearLayers();
    const o = X.operator ? order() : null;
    if (o) {
      const r = [o.rest.lat, o.rest.lng], c = [o.drop.lat, o.drop.lng];
      L.polyline([r, c], { className: "path-plan", weight: 3, dashArray: "2 9", lineCap: "round", interactive: false }).addTo(layer.order);
      L.marker(r, { icon: M.placeIcon("rest", "store", o.rest.name), keyboard: false }).addTo(layer.order).bindTooltip(o.rest.name);
      M.viewRing(c).addTo(layer.order);
      L.marker(c, { icon: M.dropIcon(), keyboard: false }).addTo(layer.order).bindTooltip("Drop spot · marker " + o.markerId);
    }
    if (refit && o && fitted !== o.id) fit();
  }
  function paintAlertsOnMap() {
    layer.alerts.clearLayers();
    (X.operator && X.alerts ? X.alerts : []).filter((a) => !a.acknowledged && a.lat != null).forEach((a) => {
      L.marker([a.lat, a.lon], { icon: M.placeIcon("alert", "alert", "Alert"), keyboard: false, zIndexOffset: 800 }).addTo(layer.alerts).bindTooltip(ALERT_KIND[a.kind] || a.kind);
    });
  }
  function fit() {
    const pts = [], o = X.operator ? order() : null, d = dronePt(), h = padPt();
    if (h) pts.push([h.lat, h.lng]);
    if (d) pts.push([d.lat, d.lng]);
    if (o) { pts.push([o.rest.lat, o.rest.lng], [o.drop.lat, o.drop.lng]); fitted = o.id; }
    if (pts.length === 1) map.setView(pts[0], 17, { animate: false });
    else if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [70, 70], maxZoom: 18, animate: false });
  }
  function paintViewButtons() {
    $("viewAll").setAttribute("aria-pressed", String(!X.follow));
    $("viewFollow").setAttribute("aria-pressed", String(X.follow));
  }
  map.on("dragstart", () => { X.follow = false; paintViewButtons(); });

  /* ------------------------------------------------------------------ the winch: hold to run */
  function holdStart(btn) {
    if (X.holding || btn.disabled || !X.operator) return;
    const dir = btn.dataset.hold, o = order();
    X.holding = dir;
    btn.classList.add("running");
    if (dir === "lower" && o && o.stage === "at_customer") send({ cmd: "order_stage", id: o.id, stage: "lowering" });
    send({ cmd: "winch", dir });
    X.holdTimer = setInterval(() => send({ cmd: "winch", dir }), 200);        // the bridge stops the winch 0.6 s after the last one
  }
  function holdStop() {
    if (!X.holding) return;
    clearInterval(X.holdTimer);
    X.holding = null;
    send({ cmd: "winch", dir: "hold" });
    document.querySelectorAll("[data-hold].running").forEach((b) => b.classList.remove("running"));
    renderDelivery(true);
  }
  document.addEventListener("pointerdown", (e) => { const b = e.target.closest("[data-hold]"); if (b) { e.preventDefault(); holdStart(b); } });
  ["pointerup", "pointercancel"].forEach((ev) => document.addEventListener(ev, holdStop));
  window.addEventListener("blur", holdStop);
  document.addEventListener("keydown", (e) => { const b = e.target.closest && e.target.closest("[data-hold]"); if (b && (e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); holdStart(b); } });
  document.addEventListener("keyup", (e) => { if (e.key === " " || e.key === "Enter") holdStop(); });

  /* ------------------------------------------------------------------ actions */
  const actions = {
    key: () => {
      if (X.operator) { send({ cmd: "logout" }); X.key = null; try { sessionStorage.removeItem("payra.operatorKey"); } catch (e) { /* nothing stored */ } return; }
      $("keyErr").textContent = ""; $("keyInput").value = "";
      $("keyDlg").showModal(); $("keyInput").focus();
    },
    "close-key": () => $("keyDlg").close(),
    "close-alert": () => $("alertDlg").close(),
    theme: () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      S.setTheme(next);
      paintTheme();
      make3d();
    },
    select: (el) => { X.selected = el.dataset.id; renderOrders(); renderDelivery(true); paintOrderOnMap(true); fit(); },
    stage: async (el) => {
      const o = order(), to = el.dataset.stage;
      if (!o) return;
      if (to === "cancelled" && !(await U.ask({ title: "Cancel order " + o.id + "?", body: "The customer will see it as cancelled.", yes: "Cancel the order", no: "Keep it", danger: true }))) return;
      send({ cmd: "order_stage", id: o.id, stage: to });
    },
    upload: (el) => { const o = order(); if (o) send({ cmd: "flight_upload", order: o.id, leg: el.dataset.leg }); },
    clear: () => send({ cmd: "flight_clear" }),
    start: async (el) => {
      const leg = el.dataset.leg, ground = leg !== "return";
      const yes = await U.ask({
        title: "Start the flight " + LEG[leg] + "?",
        body: ground ? "The drone will arm and take off from " + (order() ? order().rest.name : "the restaurant") + " on its own. Check that the food is locked in the box and everyone is clear of the propellers."
          : "The drone will climb, fly back to " + (order() ? order().rest.name : "the restaurant") + " and land on the pad it took off from. Check that the box is fully raised.",
        yes: "Start the flight", no: "Not yet"
      });
      if (yes) send({ cmd: "flight_start" });
    },
    pause: () => send({ cmd: "flight_pause" }),
    resume: () => send({ cmd: "flight_resume" }),
    cmd: async (el) => {
      const c = el.dataset.cmd;
      if (c === "land" && !(await U.ask({ title: "Land where the drone is now?", body: "It will descend straight down. Use this only if the place below is clear.", yes: "Land here", no: "Cancel", danger: true }))) return;
      if (c === "disarm" && !(await U.ask({ title: "Disarm the motors?", body: "Only on the ground.", yes: "Disarm", no: "Cancel" }))) return;
      send({ cmd: c });
    },
    "view-alert": (el) => showAlert(el.dataset.id),
    "ack-alert": (el) => { send({ cmd: "alert_ack", id: el.dataset.id }); $("alertDlg").close(); },
    "view-all": () => { X.follow = false; paintViewButtons(); fit(); },
    "view-follow": () => { X.follow = true; paintViewButtons(); const d = dronePt(); if (d) map.setView([d.lat, d.lng], Math.max(map.getZoom(), 18), { animate: false }); }
  };
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-act]");
    if (el && actions[el.dataset.act]) actions[el.dataset.act](el);
  });
  $("keyForm").addEventListener("submit", (e) => {
    e.preventDefault();
    X.key = $("keyInput").value.trim();
    $("keyErr").textContent = "";
    if (!X.key) return;
    if (!X.ws || X.ws.readyState !== 1) { $("keyErr").textContent = "The bridge isn't reachable yet."; return; }
    send({ cmd: "auth", token: X.key });
  });
  function paintTheme() {
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    $("themeBtn").innerHTML = icon(dark ? "sun" : "moon");
    $("themeBtn").setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
  }

  /* ------------------------------------------------------------------ start */
  $("viewAll").innerHTML = icon("route");
  $("viewFollow").innerHTML = icon("drone");
  paintTheme(); paintKey(); paintLink(); renderAll(); make3d();
  if (X.served) {
    fetch("/api/hello").then((r) => r.json()).then((h) => { if (h && h.ws_port) X.wsPort = h.ws_port; }).catch(() => {}).then(connect);
  }
  X.view3d = () => view3d;
  window.PayraOps = X;                                    // for the browser console, when something needs a look
})();
