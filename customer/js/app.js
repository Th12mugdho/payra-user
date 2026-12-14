/* Payra customer site: sign-in, routing and every page except the tracker (track.js). */
(function () {
  "use strict";
  const P = window.Payra, C = P.config, S = P.store, U = P.ui, G = P.geo, SIM = P.sim;
  const { esc, icon, money } = U;
  const root = document.getElementById("app");
  let current = null;                         // the mounted page: { unmount(), actions{}, onCart() }

  /* ------------------------------------------------------------------ derived facts */
  const restaurant = (id) => C.restaurants.find((r) => r.id === id) || null;
  const dropPoint = () => { const a = S.profile().address; return { lat: a.lat, lng: a.lng }; };
  const dropIsSet = () => S.profile().address.source !== "default";      // has the customer chosen the spot?
  /* Every restaurant keeps its own drones on a pad. One mission is restaurant -> customer -> restaurant:
     its drones deliver within serviceRadiusM of it, and the battery limits the flight to maxRouteM. */
  const routeLength = (rest, drop) => 2 * G.dist(rest, drop);
  const inReach = (rest, drop) => G.dist(rest, drop) <= C.serviceRadiusM && routeLength(rest, drop) <= C.maxRouteM;
  const servedBy = (pt) => C.restaurants.filter((r) => inReach(r, pt)).sort((a, b) => G.dist(a, pt) - G.dist(b, pt));
  const inService = (pt) => servedBy(pt).length > 0;
  const feeFor = (rest, drop) => Math.round(C.fee.base + C.fee.perKm * G.dist(rest, drop) / 1000);
  const flightMinutes = (rest, drop) => Math.max(1, Math.round(SIM.flightSeconds(SIM.buildPlan(rest, drop)) / 60));
  const windowMinutes = () => Math.round(C.waitSeconds / 60);
  const activeOrder = () => S.orders().find((o) => SIM.status(o).active) || null;
  const spotLabel = (a) => C.dropSpots[a.spot] || "Drop spot";
  /* A rooftop's height in storeys, ground floor included: a whole number the drone can reach, or null. */
  const storeysOf = (a) => {
    const n = Number(a.storeys);
    return a.spot === "rooftop" && String(a.storeys).trim() !== "" && Number.isInteger(n) && n >= 1 && n <= P.maxStoreys() ? n : null;
  };

  function cartInfo() {
    const c = S.cart(), drop = dropPoint();
    let rest = restaurant(c.restId), qty = 0, subtotal = 0, grams = 0;
    const lines = [];
    if (rest) rest.menu.forEach((item) => {
      const q = c.items[item.id] | 0;
      if (q > 0) { lines.push({ item, qty: q }); qty += q; subtotal += q * item.price; grams += q * item.grams; }
    });
    if (!lines.length) rest = null;
    const fee = rest ? feeFor(rest, drop) : 0;
    return { rest, lines, qty, subtotal, grams, fee, total: subtotal + fee };
  }

  /* Change one line of the cart. One drone flies from one restaurant and carries a limited weight. */
  async function changeQty(restId, itemId, delta) {
    let c = S.cart();
    const rest = restaurant(restId), item = rest && rest.menu.find((m) => m.id === itemId);
    if (!item) return;
    if (delta > 0) {
      if (!inReach(rest, dropPoint())) {
        U.toast(rest.name + " is too far from your drop spot: its drones deliver within " + U.dist(C.serviceRadiusM) + ".", "warn");
        return;
      }
      const other = restaurant(c.restId);
      if (other && other.id !== restId && Object.keys(c.items).length) {
        const yes = await U.ask({
          title: "Start a new order?",
          body: "One drone flies from one restaurant. Adding this empties your order from " + other.name + ".",
          yes: "Start new order", no: "Keep " + other.name
        });
        if (!yes) return;
        c = { restId: null, items: {} };
      }
      const now = rest.menu.reduce((g, m) => g + (c.restId === restId ? (c.items[m.id] | 0) : 0) * m.grams, 0);
      if (now + item.grams > C.maxPayloadG) {
        U.toast("That would put the box over " + U.grams(C.maxPayloadG) + ", the most one drone carries.", "warn");
        return;
      }
    }
    c.restId = restId;
    const q = Math.max(0, (c.items[itemId] | 0) + delta);
    if (q) c.items[itemId] = q; else delete c.items[itemId];
    if (!Object.keys(c.items).length) c.restId = null;
    S.saveCart(c);
    cartChanged();
  }

  function cartChanged() {
    U.keepFocus(() => {
      paintCartCount();
      const d = document.getElementById("cart");
      if (d && d.open) drawCart();
      if (current && current.onCart) current.onCart();
    });
  }

  /* ------------------------------------------------------------------ shared fragments */
  function payloadMeter(grams) {
    const pct = Math.min(100, Math.round(grams / C.maxPayloadG * 100));
    return `<div class="payload">
      <div class="payload-top"><span>${icon("weight")}Box weight</span><span><b>${U.grams(grams)}</b> of ${U.grams(C.maxPayloadG)}</span></div>
      <div class="meter${pct >= 90 ? " full" : ""}" role="meter" aria-label="Delivery box weight" aria-valuemin="0" aria-valuemax="${C.maxPayloadG}" aria-valuenow="${grams}" aria-valuetext="${U.grams(grams)} of ${U.grams(C.maxPayloadG)}"><i style="width:${pct}%"></i></div>
    </div>`;
  }
  function stepper(restId, item, qty) {
    return `<div class="stepper">
      <button type="button" data-act="dec" data-rest="${restId}" data-item="${item.id}" aria-label="Remove one ${esc(item.name)}">${icon("minus")}</button>
      <span aria-label="${qty} in your order">${qty}</span>
      <button type="button" data-act="inc" data-rest="${restId}" data-item="${item.id}" aria-label="Add one more ${esc(item.name)}">${icon("plus")}</button>
    </div>`;
  }
  function statusPill(order) {
    const s = SIM.status(order);
    const kind = s.key === "cancelled" || s.key === "missed" ? "bad" : s.key === "complete" ? "ok" : "live";
    return `<span class="pill ${kind}">${esc(s.label)}</span>`;
  }

  /* The customer's marker with its download control. Used on the profile and at checkout. */
  function markerBlock(p, compact) {
    const sheets = P.pdf.sheets(), chosen = sheets[p.markerSheet] ? p.markerSheet : "border";
    const side = P.pdf.inches(C.marker.sideMm);
    const options = Object.keys(sheets).map((k) =>
      `<option value="${k}"${k === chosen ? " selected" : ""}>${esc(sheets[k].label)}</option>`).join("");
    return `<div class="marker${compact ? " compact" : ""}">
      <div class="marker-art">${P.aruco.svg(p.markerId, { label: "Your landing marker, ArUco ID " + p.markerId })}</div>
      <div class="marker-body">
        <p class="marker-id">Marker ID <b>${p.markerId}</b></p>
        <p class="dim">${P.aruco.dict} &middot; prints ${side} &times; ${side} in (${C.marker.sideMm / 10} cm) &middot; yours alone. The drone lowers food only onto this pattern.</p>
        <div class="marker-actions">
          <label class="sr" for="sheet">Sheet to print on</label>
          <select id="sheet" data-change="sheet">${options}</select>
          <button type="button" class="btn navy" data-act="marker-pdf">${icon("download")}Download PDF</button>
        </div>
        ${p.markerDownloadedAt ? `<p class="fine ok">${icon("check")}Downloaded ${esc(U.when(p.markerDownloadedAt))}</p>` : ""}
      </div>
    </div>`;
  }

  /* The drop-spot editor: the exact point the drone flies to. The pin can be set three ways, most
     exact first: the device's own GPS, a tap or drag on a satellite view zoomed to the building, or
     coordinates pasted from a maps app. Saves to the profile as the customer edits. */
  function mountDropEditor(host, onChange) {
    const M = P.maps, a = S.profile().address;
    host.innerHTML = `
      <div class="locate">
        <button type="button" class="btn navy" id="locBtn">${icon("target")}<span>Use my current location</span></button>
        <p class="locate-note" id="locNote" role="status"></p>
      </div>
      <div class="picker" id="picker" aria-label="Map: put the pin on the spot where your marker lies"></div>
      <ul class="map-key">
        <li><i class="k k-pin"></i>Tip of the pin: where the drone flies to</li>
        <li><i class="k k-ring"></i>What its camera sees from ${C.hoverAltM} m. Your marker must lie inside.</li>
        <li><i class="k k-rest"></i>Restaurants, each with its own drones. Those within ${U.dist(C.serviceRadiusM)} of the pin deliver to it.</li>
        <li><i class="k k-me"></i>You</li>
      </ul>
      <p class="picker-status" id="pickerStatus" role="status"></p>
      <div class="fields">
        <label class="field wide"><span>Pin coordinates <span class="opt">(paste a location from a maps app to move the pin)</span></span>
          <input type="text" id="adCoords" autocomplete="off" spellcheck="false" maxlength="40"></label>
        <p class="err wide" id="adCoordsErr" role="alert"></p>
        <label class="field wide">Address<input type="text" id="adLine" value="${esc(a.line)}" autocomplete="street-address" maxlength="120" placeholder="Flat, house, road, area"></label>
        <label class="field">Drop spot<select id="adSpot">${Object.keys(C.dropSpots).map((k) =>
          `<option value="${k}"${a.spot === k ? " selected" : ""}>${esc(C.dropSpots[k])}</option>`).join("")}</select></label>
        <label class="field" id="adStoreysBox">Storeys to the roof<input type="number" id="adStoreys" value="${esc(String(a.storeys ?? ""))}" min="1" max="${P.maxStoreys()}" step="1" inputmode="numeric" enterkeyhint="done" placeholder="Ground floor counts as 1"></label>
        <p class="fine wide storeys-hint" id="adStoreysHint" aria-live="polite"></p>
        <label class="field wide"><span>Note for the Payra team <span class="opt">(optional)</span></span><input type="text" id="adNote" value="${esc(a.note)}" maxlength="140" placeholder="Marker next to the water tank, north side of the roof"></label>
      </div>`;
    const el = (id) => host.querySelector("#" + id);
    const status = el("pickerStatus"), coords = el("adCoords"), coordsErr = el("adCoordsErr");
    const btn = el("locBtn"), btnLabel = btn.querySelector("span"), note = el("locNote");
    const map = M.create(el("picker"), "picker", "satellite", true);
    map.setView([a.lat, a.lng], a.source === "default" ? 17 : 19);
    /* how far a restaurant's drones fly, drawn around the pin: the kitchens inside it deliver here */
    const area = L.circle([a.lat, a.lng], { radius: C.serviceRadiusM, className: "service-ring", interactive: false }).addTo(map);
    const rests = L.layerGroup().addTo(map);
    const drawRests = () => {
      rests.clearLayers();
      C.restaurants.forEach((r) => L.marker([r.lat, r.lng], { icon: M.placeIcon("rest", "store", r.name), keyboard: false }).addTo(rests).bindTooltip(r.name));
    };
    drawRests();
    const view = M.viewRing([a.lat, a.lng]).addTo(map);
    const pin = L.marker([a.lat, a.lng], { icon: M.dropIcon(), draggable: true, autoPan: true, zIndexOffset: 500 }).addTo(map);
    const me = M.meMarker(map);
    let locating = null, tapTimer = 0;
    let undo = null;                           // where the pin was before the last tap moved it

    /* The wheel zooms the map only after the map has been touched, so scrolling the page past it still works. */
    map.scrollWheelZoom.disable();
    map.on("mousedown", () => map.scrollWheelZoom.enable());
    map.getContainer().addEventListener("mouseleave", () => map.scrollWheelZoom.disable());

    function save(patch) {
      const cur = S.profile();
      Object.assign(cur.address, patch);
      S.saveProfile(cur);
      paint();
      if (onChange) onChange();
    }
    function place(pt, source, accuracy) {
      undo = null;
      pin.setLatLng([pt.lat, pt.lng]);
      view.setLatLng([pt.lat, pt.lng]); area.setLatLng([pt.lat, pt.lng]);
      save({ lat: pt.lat, lng: pt.lng, source, accuracy: accuracy == null ? null : Math.max(1, Math.round(accuracy)) });
    }
    function paint() {
      const ad = S.profile().address, pt = { lat: ad.lat, lng: ad.lng };
      const near = servedBy(pt), inside = near.length > 0;
      const how = ad.source === "gps" ? `Pin set from this device's location, good to about ${ad.accuracy} m.`
        : ad.source === "coords" ? "Pin set from the coordinates you entered."
        : "Pin placed by hand.";
      let kind = "ok", html = inside ? `${icon("check")}<span>${how} ${near.length === 1 ? "1 restaurant delivers" : near.length + " restaurants deliver"} here; the nearest, ${esc(near[0].name)}, is ${U.dist(G.dist(near[0], pt))} away.</span>` : "";
      if (ad.source === "default") {
        kind = "warn";
        html = `${icon("alert")}<span>This pin is only a placeholder. Use your location, or tap the map, to put it where your marker lies.</span>`;
      } else if (!inside) {
        kind = "bad";
        html = `${icon("alert")}<span>${how} No restaurant is within ${U.dist(C.serviceRadiusM)} of this spot, the farthest their drones deliver.` +
          (C.testBuild ? ` <button type="button" class="linkbtn" id="areaHere">Test build: move the sample restaurants next to this spot</button>` : "") + `</span>`;
      }
      if (undo) html = html.replace(/<\/span>$/, ` <button type="button" class="linkbtn" id="undoPin">Undo that move</button></span>`);
      paintStoreys(ad);
      status.className = "picker-status " + kind;
      status.innerHTML = html;
      if (document.activeElement !== coords) coords.value = M.formatCoords(pt);
    }
    /* The rooftop's height: the drone holds hoverAltM above the roof, so it needs the building's storeys. */
    function paintStoreys(ad) {
      const roof = ad.spot === "rooftop", box = el("adStoreysBox"), hint = el("adStoreysHint");
      box.hidden = hint.hidden = !roof;
      if (!roof) return;
      const n = storeysOf(ad), typed = String(ad.storeys ?? "").trim() !== "", max = P.maxStoreys();
      if (n) {
        const up = n * C.storeyHeightM;
        hint.className = "fine wide storeys-hint ok";
        hint.textContent = `A ${n}-storey building: the roof is about ${Math.round(up)} m up, and the drone will hold ${C.hoverAltM} m above it, about ${Math.round(up + C.hoverAltM)} m above the street.`;
      } else if (typed) {
        hint.className = "fine wide storeys-hint bad";
        hint.textContent = `Enter a whole number from 1 to ${max}. A roof more than ${max} storeys up is above the ${C.ceilingM} m (200 ft) the drone may fly.`;
      } else {
        hint.className = "fine wide storeys-hint";
        hint.textContent = `How many storeys is your building, counting the ground floor? A ground floor and 5 floors above it is 6. The drone uses it to hold ${C.hoverAltM} m above your roof.`;
      }
    }
    function setNote(kind, text) { note.className = "locate-note" + (kind ? " " + kind : ""); note.textContent = text; }
    function stopLocating() {
      if (locating) locating.stop();
      locating = null;
      btn.disabled = false; btn.removeAttribute("aria-busy");
      btnLabel.textContent = "Use my current location";
    }

    /* 1. the device's GPS: keep listening while the fix sharpens, moving the pin to the best one */
    btn.addEventListener("click", () => {
      if (locating) return;
      btn.disabled = true; btn.setAttribute("aria-busy", "true");
      btnLabel.textContent = "Finding you…";
      setNote("", "Allow location access if your browser asks.");
      let first = true;
      locating = M.locate((fix, isBest) => {
        me.show(fix);
        if (!isBest) return;
        place(fix, "gps", fix.accuracy);
        /* jump, don't glide: the pin may be kilometres from where the map was looking */
        map.setView([fix.lat, fix.lng], first ? Math.max(map.getZoom(), 19) : map.getZoom(), { animate: false });
        first = false;
        setNote("", `Within about ${Math.round(fix.accuracy)} m so far, still sharpening…`);
      }, (best) => {
        stopLocating();
        const acc = Math.round(best.accuracy);
        if (acc <= 10) setNote("ok", `Found you to within about ${acc} m. Check the pin sits on your drop spot and drag it if it is off.`);
        else if (acc <= 50) setNote("warn", `Found you only to within about ${acc} m, so the pin may be on the wrong building. Drag it onto the exact spot.`);
        else setNote("warn", `This device could only place you within about ${acc} m, which is usual for a laptop. Open this page on your phone outdoors, or drag the pin onto your building.`);
      }, (why) => {
        stopLocating();
        setNote("bad", {
          denied: "Location is blocked for this site. Allow it in your browser's site settings, or tap the map to place the pin.",
          timeout: "No position arrived in time. Move near a window or outdoors and try again, or tap the map to place the pin.",
          unavailable: "This device could not work out where it is. Tap the map to place the pin instead.",
          unsupported: "This browser cannot share a location. Tap the map to place the pin instead."
        }[why]);
      });
    });

    /* 2. by hand: drag the pin, or tap where it should go (a double tap is a zoom, not a move) */
    pin.on("dragstart", () => { stopLocating(); setNote("", ""); });
    pin.on("drag", () => { view.setLatLng(pin.getLatLng()); area.setLatLng(pin.getLatLng()); });
    pin.on("dragend", () => { const ll = pin.getLatLng(); place({ lat: ll.lat, lng: ll.lng }, "pin"); });
    map.on("click", (e) => {
      clearTimeout(tapTimer);
      tapTimer = setTimeout(() => {
        const was = S.profile().address;
        stopLocating(); setNote("", "");
        place({ lat: e.latlng.lat, lng: e.latlng.lng }, "pin");
        if (was.source !== "default") {          // a stray tap must be easy to take back
          undo = { lat: was.lat, lng: was.lng, source: was.source, accuracy: was.accuracy };
          paint();
        }
      }, 260);
    });
    map.on("dblclick", () => clearTimeout(tapTimer));

    /* 3. typed or pasted coordinates */
    coords.addEventListener("change", () => {
      const pt = M.parseCoords(coords.value);
      if (!pt) { coordsErr.textContent = "Enter latitude then longitude, like 23.772600, 90.425300."; return; }
      coordsErr.textContent = "";
      stopLocating(); setNote("", "");
      place(pt, "coords");
      map.setView([pt.lat, pt.lng], Math.max(map.getZoom(), 19), { animate: false });
    });
    coords.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); coords.blur(); } });

    /* test builds: bring the sample kitchens to wherever the tester is */
    status.addEventListener("click", (e) => {
      if (e.target.closest("#undoPin") && undo) {
        const back = undo;
        pin.setLatLng([back.lat, back.lng]); view.setLatLng([back.lat, back.lng]); area.setLatLng([back.lat, back.lng]);
        undo = null;
        save(back);
        map.panTo([back.lat, back.lng], { animate: false });
        return;
      }
      if (!e.target.closest("#areaHere")) return;
      S.moveArea(dropPoint());
      drawRests();
      paint();
      if (onChange) onChange();
      U.toast("Test build: the sample kitchens are now around your drop spot.", "ok");
    });

    el("adLine").addEventListener("input", (e) => save({ line: e.target.value }));
    el("adSpot").addEventListener("change", (e) => save({ spot: e.target.value }));
    el("adStoreys").addEventListener("input", (e) => save({ storeys: e.target.value.trim() }));
    el("adNote").addEventListener("input", (e) => save({ note: e.target.value }));
    paint();
    return { destroy: () => { stopLocating(); clearTimeout(tapTimer); map.remove(); } };
  }

  /* The picture behind the sign-in and home heroes: a Payra hexacopter holding still while its box goes
     down the tether onto the customer's own marker. Drawn here, so there are no photographs to host. */
  function skyScene(markerId) {
    const n = P.aruco.size;
    const cells = P.aruco.grid(markerId).map((row, r) => row.map((w, c) => w ? `<rect x="${c}" y="${r}" width="1.03" height="1.03"/>` : "").join("")).join("");
    /* The Payra hexacopter (Hexarotor +, as the digital twin and tools/sim/7001_gz_payra), seen from the side
       and a little above so all six rotors show. Nose to the right; the three front arms carry the colour,
       as on the real frame. Rotor k sits at 60k degrees around the hub; drawn far to near. */
    const hub = (k) => { const a = k * Math.PI / 3; return [260 + 128 * Math.cos(a), 96 + 34 * Math.sin(a)]; };
    const arm = (k) => { const [x, y] = hub(k); return `M260 96L${x.toFixed(1)} ${y.toFixed(1)}`; };
    const rotors = [4, 5, 3, 0, 2, 1].map((k) => { const [x, y] = hub(k);
      return `<rect class="sc-body" x="${(x - 7).toFixed(1)}" y="${(y - 13).toFixed(1)}" width="14" height="15" rx="4"/>` +
        `<ellipse class="sc-rotor" cx="${x.toFixed(1)}" cy="${(y - 15).toFixed(1)}" rx="46" ry="11"/>`; }).join("");
    return `<i class="cloud c1"></i><i class="cloud c2"></i><i class="cloud c3"></i>
      <svg class="scene" viewBox="0 0 520 420" aria-hidden="true">
        <polygon class="sc-cone" points="260,296 196,386 324,386"/>
        <g class="sc-marker" transform="translate(260 386) scale(1 .36) rotate(45) translate(-45 -45) scale(${90 / n})"><rect class="sc-k" width="${n}" height="${n}"/>${cells}</g>
        <g class="sc-fly">
          <g class="sc-load">
            <path class="sc-tether" d="M260 130V248"/>
            <rect class="sc-box" x="228" y="248" width="64" height="48" rx="10"/>
            <path class="sc-band" d="M228 264h64"/>
          </g>
          <path class="sc-arm sc-leg" d="M243 112L222 178M277 112L298 178M210 178h24M286 178h24"/>
          <path class="sc-arm" d="${arm(2)}${arm(3)}${arm(4)}"/>
          <path class="sc-arm sc-front" d="${arm(5)}${arm(0)}${arm(1)}"/>
          <path class="sc-side" d="M214 96L237 106.6H283L306 96V105L283 115.6H237L214 105Z"/>
          <path class="sc-body" d="M214 96L237 85.4H283L306 96L283 106.6H237Z"/>
          <ellipse class="sc-stripe" cx="260" cy="96" rx="15" ry="4"/>
          <rect class="sc-side" x="242" y="110" width="36" height="20" rx="5"/>
          ${rotors}
        </g>
      </svg>`;
  }

  /* ------------------------------------------------------------------ shell */
  function shell(active) {
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    const tab = (href, key, ic, label) =>
      `<a href="${href}" class="${active === key ? "on" : ""}"${active === key ? ' aria-current="page"' : ""}>${icon(ic)}<span>${label}</span></a>`;
    root.innerHTML = `
      <a class="skip" href="#view">Skip to content</a>
      <header class="top">
        <a class="brand" href="#/home" aria-label="Payra home"><img src="assets/icon-192.png" alt="" width="40" height="40"><span>Payra</span></a>
        <nav class="nav" aria-label="Main">
          ${tab("#/home", "home", "food", "Order")}
          ${tab("#/track", "track", "drone", "Track")}
          ${tab("#/orders", "orders", "receipt", "Orders")}
          ${tab("#/profile", "profile", "user", "Profile")}
        </nav>
        <div class="top-actions">
          <button type="button" class="iconbtn" data-act="theme" aria-label="${dark ? "Switch to light theme" : "Switch to dark theme"}">${icon(dark ? "sun" : "moon")}</button>
          <button type="button" class="cartbtn" data-act="open-cart" aria-label="Open your order">${icon("cart")}<span class="cart-label">Cart</span><span id="cartCount" class="count" hidden></span></button>
        </div>
      </header>
      <main id="view" tabindex="-1"></main>
      <footer class="foot"><span class="foot-brand">Payra <span lang="bn">পায়রা</span></span>
        <p>Autonomous drone delivery that never lands: it hovers, and lowers your food to you.${C.testBuild ? " Test build: flights are simulated and nothing is charged." : ""}</p></footer>`;
    paintCartCount();
    return document.getElementById("view");
  }
  function paintCartCount() {
    const el = document.getElementById("cartCount");
    if (!el) return;
    const n = cartInfo().qty;
    el.hidden = !n;
    el.textContent = n;
    el.parentNode.setAttribute("aria-label", n ? "Open your order, " + n + (n === 1 ? " item" : " items") : "Open your order, empty");
  }

  /* ------------------------------------------------------------------ cart drawer */
  function cartDialog() {
    let d = document.getElementById("cart");
    if (!d) {
      d = document.createElement("dialog");
      d.id = "cart"; d.className = "drawer"; d.setAttribute("aria-labelledby", "cartTitle");
      d.addEventListener("click", (e) => { if (e.target === d) d.close(); });      // click on the backdrop
      document.body.appendChild(d);
    }
    return d;
  }
  function drawCart() {
    const d = cartDialog(), info = cartInfo();
    const head = `<header class="drawer-head"><h2 id="cartTitle">Your order</h2>
      <button type="button" class="iconbtn" data-act="close-cart" aria-label="Close">${icon("close")}</button></header>`;
    if (!info.rest) {
      d.innerHTML = head + `<div class="drawer-body"><div class="empty-state small"><div class="empty-art">${icon("box")}</div>
        <p><b>The delivery box is empty.</b></p><p class="dim">Pick a restaurant and add what you fancy.</p>
        <a class="btn cta" href="#/home" data-act="close-cart">Browse restaurants</a></div></div>`;
      return;
    }
    d.innerHTML = head + `<div class="drawer-body">
        <p class="from">From <a href="#/r/${info.rest.id}" data-act="close-cart">${esc(info.rest.name)}</a></p>
        <ul class="lines">${info.lines.map((l) => `<li>
          <div class="line-name"><b>${esc(l.item.name)}</b><small>${U.grams(l.item.grams)} &middot; ${money(l.item.price)} each</small></div>
          ${stepper(info.rest.id, l.item, l.qty)}<span class="line-total">${money(l.qty * l.item.price)}</span></li>`).join("")}</ul>
        ${payloadMeter(info.grams)}
      </div>
      <footer class="drawer-foot">
        <div class="tot"><span>Food</span><span>${money(info.subtotal)}</span></div>
        <div class="tot"><span>Delivery by drone</span><span>${money(info.fee)}</span></div>
        <div class="tot total"><span>Total</span><span>${money(info.total)}</span></div>
        <a class="btn cta block" href="#/checkout" data-act="close-cart">Go to checkout${icon("arrow")}</a>
      </footer>`;
  }

  /* ------------------------------------------------------------------ pages */
  function viewLogin() {
    root.innerHTML = `
      <div class="login">
        <div class="sky" aria-hidden="true">${skyScene(C.accounts[0].markerId)}</div>
        <header class="login-top">
          <span class="brand"><img src="assets/icon-192.png" alt="" width="44" height="44"><span>Payra</span></span>
          <span class="login-bn" lang="bn">পায়রা</span>
        </header>
        <main class="login-main">
          <p class="eyebrow">Autonomous drone delivery</p>
          <h1>Food that flies.</h1>
          <p class="lede">Order from a kitchen nearby. Its own Payra drone takes off with your food, finds your marker from ${C.hoverAltM} metres up and lowers the box to you. It never lands.</p>
          <form class="login-card" id="loginForm" novalidate>
            <h2>Sign in to order</h2>
            <label class="field">Username<input type="text" id="lgUser" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="next" required></label>
            <label class="field">Password<input type="password" id="lgPass" autocomplete="current-password" enterkeyhint="go" required></label>
            <p class="err" id="lgErr" role="alert"></p>
            <button class="btn cta" type="submit">Sign in${icon("arrow")}</button>
            ${C.testBuild ? `<p class="fine">Test build. Sign in with <code>admin</code> and <code>admin</code>.</p>` : ""}
          </form>
        </main>
      </div>`;
    const form = document.getElementById("loginForm"), user = document.getElementById("lgUser"), pass = document.getElementById("lgPass");
    if (!P.maps.touchFirst()) user.focus();       // on a phone this would throw the keyboard over the page at once
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const err = document.getElementById("lgErr");
      if (!user.value.trim() || !pass.value) { err.textContent = "Enter your username and password."; (user.value.trim() ? pass : user).focus(); return; }
      if (!S.signIn(user.value, pass.value)) { err.textContent = "That username and password don't match. Check both and try again."; pass.select(); return; }
      location.hash = "#/home";
    });
  }

  function viewHome(main) {
    main.className = "wrap";
    let tag = "All";
    const tags = ["All"].concat(Array.from(new Set(C.restaurants.flatMap((r) => r.tags))));
    function draw() {
      const p = S.profile(), drop = dropPoint(), ok = inService(drop), act = activeOrder(), set = dropIsSet();
      const hour = new Date().getHours(), hello = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
      const list = C.restaurants.filter((r) => tag === "All" || r.tags.includes(tag));
      main.innerHTML = `
        <section class="hero">
          <div class="sky" aria-hidden="true">${skyScene(p.markerId)}</div>
          <div class="hero-copy">
            <p class="eyebrow">${hello}, ${esc((p.name || p.username).split(" ")[0])}</p>
            <h1>What should we fly over?</h1>
            <a class="dropchip" href="#/profile">${icon("pin")}<span><small>Dropping at</small><b>${set ? esc(spotLabel(p.address)) + " &middot; " + esc(p.address.line || P.maps.formatCoords(drop)) : "Not set yet"}</b></span><em>${set ? "Change" : "Set"}</em></a>
          </div>
        </section>
        ${act ? `<a class="banner live" href="#/track/${act.id}">${icon("drone")}<span><b>${esc(SIM.status(act).label)}</b><small>Order ${esc(act.id)} from ${esc(act.rest.name)}</small></span><em>Track${icon("arrow")}</em></a>` : ""}
        ${!ok ? `<p class="notice bad">${icon("alert")}<span>No restaurant delivers to your drop spot: each kitchen's drones fly within ${U.dist(C.serviceRadiusM)} of it. <a href="#/profile">Move the pin</a> closer to one to order.</span></p>` : ""}
        ${!set || !p.markerDownloadedAt ? `<section class="setup" aria-labelledby="setupTitle">
          <h2 id="setupTitle">Two things before your first flight</h2>
          <div class="setup-grid">
            <a class="setup-item${set ? " done" : " locate-nudge"}" href="#/profile"><span class="setup-n">${set ? icon("check") : "1"}</span>
              <span><b>Set your drop spot</b><small>Use your phone's location, then fine-tune the pin on a satellite view.</small></span>
              <em>${set ? "Done" : "Set it" + icon("arrow")}</em></a>
            <a class="setup-item${p.markerDownloadedAt ? " done" : " marker-nudge"}" href="#/profile"><span class="setup-n">${p.markerDownloadedAt ? icon("check") : "2"}</span>
              <span><b>Print your landing marker</b><small>The drone lowers food only onto your marker. One ${P.pdf.inches(C.marker.sideMm)}-inch print, made once.</small></span>
              <em>${p.markerDownloadedAt ? "Done" : "Get it" + icon("arrow")}</em></a>
          </div>
        </section>` : ""}
        <section>
          <div class="sec-head"><h2>Kitchens in flying range</h2>
            <div class="chips" role="group" aria-label="Filter by kind of food">${tags.map((t) =>
              `<button type="button" class="chip-btn" data-act="tag" data-tag="${esc(t)}" aria-pressed="${t === tag}">${esc(t)}</button>`).join("")}</div>
          </div>
          <div class="grid">${list.map((r) => `
            <a class="rcard${inReach(r, drop) ? "" : " far"}" href="#/r/${r.id}" style="--h:${r.hue}">
              <div class="rcard-art">${inReach(r, drop)
                ? `<span class="tagchip">${icon("clock")}about ${flightMinutes(r, drop)} min</span>`
                : `<span class="tagchip">${icon("alert")}Too far for its drones</span>`}<span class="emoji" aria-hidden="true">${r.emoji}</span></div>
              <div class="rcard-body"><h3>${esc(r.name)}</h3><p class="tags">${r.tags.map(esc).join(" &middot; ")}</p><p class="blurb">${esc(r.blurb)}</p>
                <p class="rmeta"><span>${U.dist(G.dist(r, drop))} from you</span><span>${money(feeFor(r, drop))} delivery</span><i class="go">${icon("arrow")}</i></p></div>
            </a>`).join("")}</div>
        </section>
        <section class="how" aria-labelledby="howTitle">
          <h2 id="howTitle">How a Payra delivery works</h2>
          <ol>
            <li><b>You order</b><span>Dishes from one kitchen, up to ${U.grams(C.maxPayloadG)} in the box.</span></li>
            <li><b>The kitchen loads its drone</b><span>Every restaurant keeps Payra drones on its own pad. Staff lock your food into the box and it takes off.</span></li>
            <li><b>You watch it fly</b><span>Follow the drone on a live map all the way to you.</span></li>
            <li><b>The box comes down</b><span>It finds your marker, holds at ${C.hoverAltM} m and lowers the box on a tether.</span></li>
          </ol>
        </section>`;
    }
    draw();
    return {
      actions: {
        tag: (el) => {
          tag = el.dataset.tag;
          draw();
          const chip = main.querySelector(`[data-tag="${CSS.escape(tag)}"]`);
          if (chip) chip.focus({ preventScroll: true });       // the redraw replaced the chip that had focus
        }
      }
    };
  }

  function viewRestaurant(main, id) {
    const r = restaurant(id);
    if (!r) { location.replace("#/home"); return null; }
    main.className = "wrap";
    const cats = Array.from(new Set(r.menu.map((m) => m.cat)));
    function draw() {
      const c = S.cart(), mine = c.restId === r.id, info = cartInfo(), drop = dropPoint(), reach = inReach(r, drop);
      main.innerHTML = `
        <a class="backlink" href="#/home">${icon("back")}All kitchens</a>
        <header class="rhead" style="--h:${r.hue}">
          <div class="rhead-copy"><p class="tags">${r.tags.map(esc).join(" &middot; ")}</p><h1>${esc(r.name)}</h1><p class="blurb">${esc(r.blurb)}</p>
            <p class="rmeta"><span>${icon("clock")}about ${flightMinutes(r, drop)} min to your marker</span><span>${icon("route")}${U.dist(G.dist(r, drop))} from you</span><span>${money(feeFor(r, drop))} delivery</span></p></div>
          <span class="emoji" aria-hidden="true">${r.emoji}</span>
        </header>
        ${!reach ? `<p class="notice bad">${icon("alert")}<span>Too far from your drop spot: ${U.dist(G.dist(r, drop))} away, and ${esc(r.name)}'s drones deliver within ${U.dist(C.serviceRadiusM)}. <a href="#/home">Choose a closer kitchen</a> or <a href="#/profile">check your drop spot</a>.</span></p>` : ""}
        ${cats.map((cat) => `<section class="menu"><h2>${esc(cat)}</h2><ul>${r.menu.filter((m) => m.cat === cat).map((m) => {
          const q = mine ? (c.items[m.id] | 0) : 0;
          return `<li class="dish${q ? " in" : ""}"><div class="dish-text"><h3>${esc(m.name)}</h3><p>${esc(m.desc)}</p>
              <p class="dish-meta"><b>${money(m.price)}</b><span>${U.grams(m.grams)}</span></p></div>
            ${q ? stepper(r.id, m, q) : `<button type="button" class="btn add" data-act="inc" data-rest="${r.id}" data-item="${m.id}" aria-label="Add ${esc(m.name)} to your order"${reach ? "" : " disabled"}>${icon("plus")}Add</button>`}</li>`;
        }).join("")}</ul></section>`).join("")}
        ${info.rest && info.rest.id === r.id ? `<div class="cartbar"><button type="button" class="btn cta block" data-act="open-cart">
          <span>${info.qty} ${info.qty === 1 ? "item" : "items"} &middot; ${U.grams(info.grams)}</span><span>View order &middot; ${money(info.subtotal)}</span></button></div>` : ""}`;
    }
    draw();
    return { onCart: draw };
  }

  function viewCheckout(main) {
    main.className = "wrap";
    if (!cartInfo().rest) {
      main.innerHTML = `<section class="empty-state"><div class="empty-art">${icon("box")}</div><h1>Nothing to check out yet</h1>
        <p>Add dishes from a kitchen and come back here to send the drone.</p><a class="btn cta" href="#/home">Browse restaurants</a></section>`;
      return null;
    }
    let agreed = false;
    main.innerHTML = `
      <a class="backlink" href="#/home">${icon("back")}Keep browsing</a>
      <h1>Checkout</h1>
      <div class="checkout">
        <div class="co-steps">
          <section class="card"><h2><span class="num">1</span>Where the box comes down</h2><div id="coDrop"></div></section>
          <section class="card"><h2><span class="num">2</span>Your landing marker</h2><div id="coMarker"></div>
            <label class="check"><input type="checkbox" id="coAgree"><span>My marker is printed and lying flat at the drop spot, with open sky above it.</span></label></section>
          <section class="card"><h2><span class="num">3</span>Payment</h2>
            <p class="dim">You pay before the drone is sent. When your food is loaded, you have ${windowMinutes()} minutes to reach your marker and press
              &ldquo;I'm at my marker&rdquo;: the drone takes off only then. If you don't, it stays at the restaurant and we refund the food, not the delivery fee.</p>
            <p class="fine">Test build: no real payment is taken.</p></section>
        </div>
        <aside class="card co-sum" id="coSum" aria-label="Order summary"></aside>
      </div>
      <div class="paybar" id="coBar"></div>`;
    const editor = mountDropEditor(main.querySelector("#coDrop"), drawSum);
    function drawMarker() { main.querySelector("#coMarker").innerHTML = markerBlock(S.profile(), true); }
    function problem() {
      const p = S.profile(), info = cartInfo();
      if (!dropIsSet()) return "Set your drop spot in step 1: use your location, or tap the map where your marker lies.";
      if (!inService(dropPoint())) return "No restaurant delivers to your drop spot. Move the pin to within " + U.dist(C.serviceRadiusM) + " of one.";
      if (info.rest && !inReach(info.rest, dropPoint())) return info.rest.name + " is too far from your drop spot (" + U.dist(G.dist(info.rest, dropPoint())) + "; its drones deliver within " + U.dist(C.serviceRadiusM) + "). Choose a closer kitchen.";
      if (!p.address.line.trim()) return "Add your address in step 1 so the Payra team can find the building.";
      if (p.address.spot === "rooftop" && !storeysOf(p.address)) return "Enter how many storeys your building has in step 1 (1 to " + P.maxStoreys() + "), so the drone knows how high your roof is.";
      if (activeOrder()) return "You already have a delivery in the air. Wait for it to finish before sending another drone.";
      if (!agreed) return "Tick the box in step 2 once your marker is in place.";
      return "";
    }
    function drawSum() {
      const info = cartInfo(), host = main.querySelector("#coSum");
      if (!info.rest) { route(); return; }                 // last dish removed: show the empty checkout
      const why = problem(), blocked = why && !why.startsWith("Tick");
      host.innerHTML = `
        <h2>${esc(info.rest.name)}</h2>
        <ul class="lines">${info.lines.map((l) => `<li><div class="line-name"><b>${esc(l.item.name)}</b><small>${U.grams(l.item.grams)} &middot; ${money(l.item.price)} each</small></div>
          ${stepper(info.rest.id, l.item, l.qty)}<span class="line-total">${money(l.qty * l.item.price)}</span></li>`).join("")}</ul>
        ${payloadMeter(info.grams)}
        <div class="tot"><span>Food</span><span>${money(info.subtotal)}</span></div>
        <div class="tot"><span>Delivery by drone, ${U.dist(G.dist(info.rest, dropPoint()))}</span><span>${money(info.fee)}</span></div>
        <div class="tot total"><span>Total</span><span>${money(info.total)}</span></div>
        <p class="eta-line">${icon("clock")}About ${flightMinutes(info.rest, dropPoint())} min flight once you're at your marker</p>
        ${P.live.on && P.live.home && P.live.home.id !== info.rest.id ? `<p class="fine">Test build: the drone at the operations desk stands on ${esc(P.live.home.name)}'s pad, so an order from ${esc(info.rest.name)} waits until a drone is flown there.</p>` : ""}
        <p class="err" id="coErr" role="alert">${blocked ? esc(why) : ""}</p>
        <button type="button" class="btn cta block" data-act="place">Proceed to payment &middot; ${money(info.total)}</button>
        ${activeOrder() ? `<a class="btn block" href="#/track">Track current delivery</a>` : ""}`;
      main.querySelector("#coBar").innerHTML = `<button type="button" class="btn cta block" data-act="place">
        <span>Proceed to payment</span><span>${money(info.total)}</span></button>`;
    }
    drawMarker(); drawSum();
    main.querySelector("#coAgree").addEventListener("change", (e) => { agreed = e.target.checked; drawSum(); });

    return {
      unmount: () => editor.destroy(),
      onCart: drawSum,
      onMarker: drawMarker,
      actions: {
        place: () => {
          const why = problem();
          if (why) {
            const err = main.querySelector("#coErr");
            err.textContent = why;
            const box = err.getBoundingClientRect();
            if (box.bottom < 0 || box.top > window.innerHeight) U.toast(why, "warn");     // the message itself is off screen
            if (why.startsWith("Tick")) main.querySelector("#coAgree").focus();
            return;
          }
          payDialog(cartInfo()).then((paid) => { if (paid) placeOrder(); });
        }
      }
    };

    /* Paid: build the order, save it and send it. */
    function placeOrder() {
      const info = cartInfo(), p = S.profile(), a = p.address, now = Date.now();
      const drop = { lat: a.lat, lng: a.lng };
      const order = {
        id: S.nextOrderId(), placedAt: now, markerId: p.markerId,
        rest: { id: info.rest.id, name: info.rest.name, lat: info.rest.lat, lng: info.rest.lng },
        drop: { lat: a.lat, lng: a.lng, line: a.line.trim(), spot: a.spot, storeys: a.spot === "rooftop" ? storeysOf(a) : 0, note: a.note,
                source: a.source, accuracy: a.accuracy },    // how the pin was set, for the operator
        items: info.lines.map((l) => ({ id: l.item.id, name: l.item.name, price: l.item.price, grams: l.item.grams, qty: l.qty })),
        subtotal: info.subtotal, fee: info.fee, total: info.total, grams: info.grams,
        plan: SIM.buildPlan(info.rest, drop),
        clock: { sim: 0, real: now, speed: 1 },
        paid: { at: now, amount: info.total, method: "test" }
      };
      const finish = () => { S.saveOrder(order); S.clearCart(); location.hash = "#/track/" + order.id; };
      if (!P.live.on) return finish();                       // no operations desk behind this page: simulated flight
      /* Hand the order to the operator. Another customer may have used the same number, so try a few. */
      const err = main.querySelector("#coErr");
      order.live = true;
      const attempt = (left) => P.live.send(order, p).then((r) => {
        if (r.ok) return finish();
        if (r.taken && left > 0) { order.id = S.nextOrderId(); return attempt(left - 1); }
        err.textContent = "The order was not sent: " + r.error;
      });
      attempt(5);
    }
  }

  /* The payment step. Test build: nothing is charged, but the customer sees what they would agree to.
     Resolves true when they pay. */
  function payDialog(info) {
    return new Promise((resolve) => {
      const d = document.createElement("dialog");
      let settled = false;
      d.className = "modal";
      d.innerHTML = `<form method="dialog"><h2>Payment</h2>
        <ul class="lines-plain pay-lines"><li><span>Food</span><span>${money(info.subtotal)}</span></li>
          <li><span>Delivery by drone</span><span>${money(info.fee)}</span></li>
          <li class="total"><span>To pay now</span><span>${money(info.total)}</span></li></ul>
        <ul class="pay-rules">
          <li>Cancel before your food is loaded: <b>everything is refunded</b>.</li>
          <li>Once it is loaded, you have <b>${windowMinutes()} minutes</b> to reach your marker and press &ldquo;I'm at my marker&rdquo;. The drone takes off only then. Keep the tracking page open: it alerts you.</li>
          <li>Not pressed in time: the drone stays at the restaurant. <b>The food (${money(info.subtotal)}) is refunded; the delivery fee (${money(info.fee)}) is not.</b></li>
        </ul>
        <p class="fine">Test build: no real payment is taken.</p>
        <div class="modal-actions"><button type="button" class="btn" value="no">Back</button>
          <button type="button" class="btn cta" value="yes">Pay ${money(info.total)}</button></div></form>`;
      const finish = (yes) => {
        if (settled) return;
        settled = true;
        if (d.open) d.close();
        d.remove();
        resolve(yes);
      };
      d.addEventListener("click", (e) => {
        const b = e.target.closest("button[value]");
        if (!b) return;
        /* Ask now, while the click counts as the customer's own: the tracker uses it to alert them when the food is loaded. */
        if (b.value === "yes" && "Notification" in window && Notification.permission === "default") {
          try { Notification.requestPermission(); } catch (err) { /* old Safari: callback form only */ }
        }
        finish(b.value === "yes");
      });
      d.addEventListener("cancel", (e) => { e.preventDefault(); finish(false); });
      document.body.appendChild(d);
      d.showModal();
    });
  }

  function viewTrack(main, id) {
    const orders = S.orders();
    if (!id) {                                 // the Track tab: go to the delivery in the air, under its own address
      const act = activeOrder();
      if (act) { location.replace("#/track/" + act.id); return null; }
    }
    const order = id ? S.order(id) : null;
    if (id && !order) { location.replace("#/orders"); return null; }
    if (!order) {
      main.className = "wrap";
      main.innerHTML = `<section class="empty-state"><div class="empty-art">${icon("drone")}</div><h1>No drone in the air</h1>
        <p>${orders.length ? "Your last delivery is finished." : "Place an order and you can follow the drone here, from the restaurant's pad to your marker."}</p>
        <div class="row-actions"><a class="btn cta" href="#/home">Order food</a>${orders.length ? `<a class="btn" href="#/orders">Past orders</a>` : ""}</div></section>`;
      return null;
    }
    return P.trackView(main, order, { reload: route });
  }

  function viewOrders(main) {
    main.className = "wrap narrow";
    const orders = S.orders();
    if (!orders.length) {
      main.innerHTML = `<h1>Orders</h1><section class="empty-state"><div class="empty-art">${icon("receipt")}</div>
        <p><b>No orders yet.</b></p><p class="dim">Your deliveries will be listed here.</p><a class="btn cta" href="#/home">Order food</a></section>`;
      return null;
    }
    main.innerHTML = `<h1>Orders</h1><ul class="orders">${orders.map((o) => {
      const s = SIM.status(o);
      return `<li class="card order">
        <div class="order-top"><div><h2>${esc(o.rest.name)}</h2><p class="dim">${esc(o.id)} &middot; ${esc(U.when(o.placedAt))}</p></div>${statusPill(o)}</div>
        <p class="order-items">${o.items.map((it) => it.qty + " &times; " + esc(it.name)).join(", ")}</p>
        <div class="order-foot"><b>${money(o.total)}</b><div class="row-actions">
          ${s.active ? `<a class="btn cta sm" href="#/track/${o.id}">${icon("drone")}Track</a>` : `<a class="btn sm" href="#/track/${o.id}">Details</a>`}
          <button type="button" class="btn sm" data-act="reorder" data-id="${o.id}">Order again</button></div></div>
      </li>`;
    }).join("")}</ul>`;
    return {
      actions: {
        reorder: async (el) => {
          const o = S.order(el.dataset.id), r = o && restaurant(o.rest.id);
          if (!r) return;
          const cur = cartInfo();
          if (cur.rest && !(await U.ask({ title: "Replace your current order?", body: "Your box already has food from " + cur.rest.name + ".", yes: "Replace it", no: "Keep it" }))) return;
          const items = {};
          let grams = 0;
          o.items.forEach((it) => { const m = r.menu.find((x) => x.id === it.id); if (m && grams + m.grams * it.qty <= C.maxPayloadG) { items[m.id] = it.qty; grams += m.grams * it.qty; } });
          if (!Object.keys(items).length) { U.toast("Those dishes are no longer on the menu.", "warn"); return; }
          S.saveCart({ restId: r.id, items });
          location.hash = "#/checkout";
        }
      }
    };
  }

  function viewProfile(main) {
    main.className = "wrap narrow";
    const p = S.profile();
    main.innerHTML = `
      <h1>Profile</h1>
      <section class="card"><h2>Your landing marker</h2><div id="pfMarker"></div>
        <ol class="marker-steps">
          <li>Take the PDF to a print shop. Print at 100% on matt material (banner or board, not glossy): the black square must measure ${P.pdf.inches(C.marker.sideMm)} &times; ${P.pdf.inches(C.marker.sideMm)} in (${C.marker.sideMm / 10} cm).</li>
          <li>Fix it flat where the box should land, with open sky straight above and the white border showing.</li>
          <li>Leave it there. Every Payra delivery to you uses this same marker.</li>
          <li>Keep it to yourself: don't post a photo of it online. It is how the drone knows it has found you.</li>
        </ol></section>
      <section class="card"><h2>Drop spot</h2><div id="pfDrop"></div></section>
      <section class="card"><h2>Account</h2>
        <div class="fields">
          <label class="field">Name<input type="text" id="pfName" value="${esc(p.name)}" autocomplete="name" maxlength="60"></label>
          <label class="field">Phone<input type="tel" id="pfPhone" value="${esc(p.phone)}" autocomplete="tel" maxlength="20" placeholder="01XXXXXXXXX"></label>
          <label class="field">Username<input type="text" value="${esc(p.username)}" readonly></label>
        </div>
        <p class="fine" id="pfSaved" role="status"></p>
        <button type="button" class="btn" data-act="signout">${icon("logout")}Sign out</button>
      </section>`;
    const editor = mountDropEditor(main.querySelector("#pfDrop"));
    function drawMarker() { main.querySelector("#pfMarker").innerHTML = markerBlock(S.profile(), false); }
    drawMarker();
    const saved = main.querySelector("#pfSaved");
    const bind = (sel, key) => main.querySelector(sel).addEventListener("input", (e) => {
      const cur = S.profile(); cur[key] = e.target.value; S.saveProfile(cur); saved.textContent = "Saved on this device.";
    });
    bind("#pfName", "name"); bind("#pfPhone", "phone");
    return { unmount: () => editor.destroy(), onMarker: drawMarker };
  }

  /* ------------------------------------------------------------------ actions shared by all pages */
  const actions = {
    inc: (el) => changeQty(el.dataset.rest, el.dataset.item, +1),
    dec: (el) => changeQty(el.dataset.rest, el.dataset.item, -1),
    "open-cart": () => { drawCart(); const d = cartDialog(); if (!d.open) d.showModal(); },
    "close-cart": () => { const d = document.getElementById("cart"); if (d && d.open) d.close(); },
    theme: () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      S.setTheme(next);
      const b = document.querySelector('[data-act="theme"]');
      if (b) { b.innerHTML = icon(next === "dark" ? "sun" : "moon"); b.setAttribute("aria-label", next === "dark" ? "Switch to light theme" : "Switch to dark theme"); }
    },
    signout: () => { actions["close-cart"](); S.signOut(); location.hash = "#/login"; },
    "marker-pdf": () => {
      const p = S.profile(), sel = document.getElementById("sheet");
      const sheet = P.pdf.markerSheet({ id: p.markerId, username: p.username, sheet: sel ? sel.value : p.markerSheet });
      P.pdf.download(sheet.blob, sheet.filename);
      p.markerDownloadedAt = Date.now();
      p.markerSheet = sheet.sheet;
      S.saveProfile(p);
      U.toast("Saved " + sheet.filename + ". Have it printed at 100%.", "ok");
      if (current && current.onMarker) U.keepFocus(current.onMarker);
    }
  };
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const fn = (current && current.actions && current.actions[el.dataset.act]) || actions[el.dataset.act];
    if (fn) fn(el, e);
  });
  document.addEventListener("change", (e) => {
    if (e.target.dataset && e.target.dataset.change === "sheet") { const p = S.profile(); p.markerSheet = e.target.value; S.saveProfile(p); }
  });

  /* ------------------------------------------------------------------ router */
  const ROUTES = [
    [/^\/home$/, "home", viewHome],
    [/^\/r\/([\w-]+)$/, "home", viewRestaurant],
    [/^\/checkout$/, "home", viewCheckout],
    [/^\/track(?:\/([\w-]+))?$/, "track", viewTrack],
    [/^\/orders$/, "orders", viewOrders],
    [/^\/profile$/, "profile", viewProfile]
  ];
  function route() {
    const path = location.hash.replace(/^#/, "") || "/home";
    if (current && current.unmount) current.unmount();
    current = null;
    if (!S.session()) {
      if (path !== "/login") { location.replace("#/login"); return; }
      viewLogin();
      return;
    }
    const hit = ROUTES.map((r) => ({ m: path.match(r[0]), r })).find((x) => x.m);
    if (!hit) { location.replace("#/home"); return; }
    const main = shell(hit.r[1]);
    current = hit.r[2](main, hit.m[1]) || null;
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", route);
  route();
  /* If an operations bridge serves this page, draw again once it has told us where its drone's pad is. */
  P.live.init().then((on) => { if (on) route(); });
})();
