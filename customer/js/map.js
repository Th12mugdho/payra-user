/* Payra customer site: everything the two maps share (drop-spot editor and tracker).
   - street and satellite layers, zoomable past the tiles' native depth so a rooftop fills the view
   - a pin whose tip is the exact point, and a ring showing what the drone's camera sees from hover height
   - the customer's own position from the device's GPS */
(function () {
  "use strict";
  var P = window.Payra, C = P.config, S = P.store, U = P.ui;

  var LAYERS = {
    street: {
      label: "Map",
      url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
      opts: { maxNativeZoom: 19, maxZoom: 21, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }
    },
    satellite: {
      label: "Satellite",
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      opts: { maxNativeZoom: 19, maxZoom: 21, attribution: "Imagery &copy; Esri, Maxar" }
    }
  };

  /* How far from the pin the marker may lie and still be in the camera's view at hover height. */
  function viewRadius() { return C.hoverAltM * Math.tan(C.cameraFovDeg / 2 * Math.PI / 180); }

  /* Is this a phone or tablet, where a finger does the pointing? */
  function touchFirst() { return !!(window.matchMedia && matchMedia("(pointer: coarse)").matches); }

  /* A Leaflet map with a Map/Satellite switch. kind ("picker" or "tracker") remembers the choice.
     embedded: the map sits inside a page that scrolls. On a phone one finger then scrolls the page
     and two fingers move and zoom the map, so a thumb passing over it never gets stuck. */
  function create(el, kind, fallbackLayer, embedded) {
    var twoFingers = !!embedded && touchFirst();
    var map = L.map(el, { zoomControl: false, maxZoom: 21, dragging: !twoFingers });
    if (twoFingers) {
      var hint = L.DomUtil.create("div", "map-hint", map.getContainer()), hintTimer = 0;
      hint.textContent = "Use two fingers to move the map";
      map.getContainer().addEventListener("touchmove", function (e) {
        var onControl = e.target.closest && e.target.closest(".leaflet-marker-icon, .leaflet-control");
        if (e.touches.length !== 1 || onControl) { hint.classList.remove("on"); return; }
        hint.classList.add("on");
        clearTimeout(hintTimer);
        hintTimer = setTimeout(function () { hint.classList.remove("on"); }, 1300);
      }, { passive: true });
    }
    L.control.zoom({ position: "bottomright" }).addTo(map);
    var tiles = {}, current = null, box = null;
    Object.keys(LAYERS).forEach(function (k) { tiles[k] = L.tileLayer(LAYERS[k].url, LAYERS[k].opts); });

    function use(name) {
      if (!tiles[name]) name = "street";
      if (current) map.removeLayer(tiles[current]);
      current = name;
      tiles[name].addTo(map);
      map.getContainer().classList.toggle("on-satellite", name === "satellite");
      if (box) Array.prototype.forEach.call(box.children, function (b) { b.setAttribute("aria-pressed", String(b.dataset.layer === name)); });
    }
    var Switch = L.Control.extend({
      onAdd: function () {
        box = L.DomUtil.create("div", "layer-switch");
        box.setAttribute("role", "group");
        box.setAttribute("aria-label", "Map style");
        box.innerHTML = Object.keys(LAYERS).map(function (k) {
          return '<button type="button" data-layer="' + k + '">' + LAYERS[k].label + "</button>";
        }).join("");
        L.DomEvent.disableClickPropagation(box);
        box.addEventListener("click", function (e) {
          var b = e.target.closest("button");
          if (b) { use(b.dataset.layer); S.setMapLayer(kind, b.dataset.layer); }
        });
        return box;
      }
    });
    new Switch({ position: "topright" }).addTo(map);
    use(S.mapLayer(kind) || fallbackLayer || "street");

    /* Leaflet measures its box once; re-measure whenever the layout changes it. */
    if (window.ResizeObserver) {
      var ro = new ResizeObserver(function () { map.invalidateSize({ pan: false }); });
      ro.observe(map.getContainer());
      map.on("unload", function () { ro.disconnect(); });
    }
    map.layerName = function () { return current; };
    return map;
  }

  /* The drop spot: a pin whose tip is the point. */
  function dropIcon() {
    return L.divIcon({
      className: "pin-drop", iconSize: [34, 46], iconAnchor: [17, 45], tooltipAnchor: [0, -40],
      html: '<svg viewBox="0 0 34 46" aria-hidden="true"><path class="pin-body" d="M17 45C17 45 3 28.5 3 16a14 14 0 1 1 28 0c0 12.5-14 29-14 29z"/>' +
        '<circle class="pin-eye" cx="17" cy="16" r="5.5"/></svg><span class="sr">Your drop spot</span>'
    });
  }
  function placeIcon(kind, iconName, label) {
    return L.divIcon({
      className: "mk mk-" + kind, iconSize: [36, 36], iconAnchor: [18, 18],
      html: U.icon(iconName) + '<span class="sr">' + U.esc(label) + "</span>"
    });
  }
  /* The patch of ground the box camera sees when the drone holds above the pin. */
  function viewRing(latlng) {
    return L.circle(latlng, { radius: viewRadius(), className: "view-ring", interactive: false });
  }

  /* The customer's own position: a dot, and a circle as wide as the fix is uncertain. */
  function meMarker(map) {
    var dot = null, ring = null;
    return {
      show: function (fix) {
        var ll = [fix.lat, fix.lng];
        if (!dot) {
          ring = L.circle(ll, { radius: fix.accuracy, className: "me-ring", interactive: false }).addTo(map);
          dot = L.circleMarker(ll, { radius: 7, className: "me-dot", interactive: false }).addTo(map);
        } else { ring.setLatLng(ll); ring.setRadius(fix.accuracy); dot.setLatLng(ll); }
      }
    };
  }

  /* Ask the device where it is and keep listening while the fix sharpens.
     onFix(fix, isBest) for every reading; onDone(best) when good enough or out of time;
     onFail(reason) with "denied", "unavailable", "timeout" or "unsupported".
     Returns { stop() }. */
  var GOOD_ENOUGH_M = 6, LISTEN_MS = 12000;
  function locate(onFix, onDone, onFail) {
    if (!navigator.geolocation) { onFail("unsupported"); return { stop: function () {} }; }
    var best = null, finished = false, id = null, timer = null;
    function finish() {
      if (finished) return;
      finished = true;
      if (id != null) navigator.geolocation.clearWatch(id);
      clearTimeout(timer);
    }
    id = navigator.geolocation.watchPosition(function (pos) {
      if (finished) return;
      var fix = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
      var isBest = !best || fix.accuracy < best.accuracy;
      if (isBest) best = fix;
      onFix(fix, isBest);
      if (best.accuracy <= GOOD_ENOUGH_M) { finish(); onDone(best); }
    }, function (err) {
      if (finished) return;
      finish();
      if (best) onDone(best);
      else onFail(err.code === 1 ? "denied" : err.code === 3 ? "timeout" : "unavailable");
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
    timer = setTimeout(function () { if (best && !finished) { finish(); onDone(best); } }, LISTEN_MS);
    return { stop: finish };
  }

  /* "23.7726, 90.4253" (as copied from a maps app) -> {lat, lng}, or null. */
  function parseCoords(text) {
    var m = String(text).trim().match(/^\(?\s*(-?\d{1,3}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?$/);
    if (!m) return null;
    var lat = Number(m[1]), lng = Number(m[2]);
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return null;
    return { lat: lat, lng: lng };
  }
  function formatCoords(pt) { return pt.lat.toFixed(6) + ", " + pt.lng.toFixed(6); }   // six decimals is about 0.1 m

  P.maps = {
    create: create, touchFirst: touchFirst, dropIcon: dropIcon, placeIcon: placeIcon, viewRing: viewRing, viewRadius: viewRadius,
    meMarker: meMarker, locate: locate, parseCoords: parseCoords, formatCoords: formatCoords
  };
})();
