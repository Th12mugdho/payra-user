/* Payra customer site: small shared pieces (icons, formatting, toasts, dialogs). */
(function () {
  "use strict";
  var P = window.Payra;

  var ICONS = {
    food: '<path d="M6 3v7a2 2 0 0 0 4 0V3M8 12v9"/><path d="M17 3c-2 1.6-3 4-3 7h3zM17 10v11"/>',
    cart: '<circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2 3h3l2.6 12.2a1 1 0 0 0 1 .8h9.6a1 1 0 0 0 1-.8L21 7H6"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    receipt: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
    pin: '<path d="M12 21s7-6.2 7-11a7 7 0 1 0-14 0c0 4.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>',
    home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
    store: '<path d="M4 9l1-5h14l1 5"/><path d="M5 9v11h14V9"/><path d="M4 9a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0A2.7 2.7 0 0 0 20 9"/><path d="M10 20v-6h4v6"/>',
    drone: '<circle cx="12" cy="4" r="2.3"/><circle cx="18.93" cy="8" r="2.3"/><circle cx="18.93" cy="16" r="2.3"/><circle cx="12" cy="20" r="2.3"/><circle cx="5.07" cy="16" r="2.3"/><circle cx="5.07" cy="8" r="2.3"/>' +
      '<path d="M12 8.9V6.3M14.68 10.45l2.17-1.25M14.68 13.55l2.17 1.25M12 15.1v2.6M9.32 13.55l-2.17 1.25M9.32 10.45l-2.17-1.25"/><circle cx="12" cy="12" r="2.8"/>',   // the hexacopter from above, nose up
    download: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    arrow: '<path d="M7 17L17 7M8 7h9v9"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/>',
    logout: '<path d="M14 4h5v16h-5"/><path d="M10 8l-4 4 4 4M6 12h9"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    weight: '<path d="M6.5 8h11l2 12h-15z"/><circle cx="12" cy="5.5" r="2.5"/>',
    target: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
    route: '<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M8.5 18H15a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h6.5"/>',
    alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.5"/>',
    box: '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v8"/>'
  };

  function icon(name, cls) {
    return '<svg class="i' + (cls ? " " + cls : "") + '" viewBox="0 0 24 24" aria-hidden="true">' + (ICONS[name] || "") + "</svg>";
  }
  var ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }

  function money(n) { return "৳" + Math.round(n).toLocaleString("en-US"); }          // taka sign
  function grams(g) { return g >= 1000 ? (Math.round(g / 10) / 100) + " kg" : Math.round(g) + " g"; }
  function dist(m) { return m >= 1000 ? (m / 1000).toFixed(1) + " km" : Math.round(m / 10) * 10 + " m"; }
  function dur(s) {
    s = Math.max(0, Math.round(s));
    if (s < 60) return s + " s";
    var m = Math.floor(s / 60), r = s % 60;
    return m + " min" + (m < 10 && r ? " " + r + " s" : "");
  }
  function when(ms) {
    var d = new Date(ms), today = new Date().toDateString() === d.toDateString();
    var t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return today ? "Today, " + t : d.toLocaleDateString([], { day: "numeric", month: "short" }) + ", " + t;
  }

  function toast(msg, kind) {
    var box = document.getElementById("toasts"), el = document.createElement("div");
    el.className = "toast" + (kind ? " " + kind : "");
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(function () { el.classList.add("out"); }, 4200);
    setTimeout(function () { el.remove(); }, 4700);
  }

  /* A yes/no question in a real dialog (keyboard-trapped, Esc cancels). Resolves true or false. */
  function ask(o) {
    return new Promise(function (resolve) {
      var d = document.createElement("dialog"), settled = false;
      d.className = "modal";
      d.innerHTML = '<form method="dialog"><h2>' + esc(o.title) + "</h2><p>" + esc(o.body) + '</p><div class="modal-actions">' +
        '<button type="button" class="btn" value="no">' + esc(o.no || "Cancel") + '</button>' +
        '<button type="button" class="btn ' + (o.danger ? "danger" : "cta") + '" value="yes">' + esc(o.yes || "OK") + "</button></div></form>";
      function finish(answer) {
        if (settled) return;
        settled = true;
        if (d.open) d.close();                 // hands focus back to whatever opened the dialog
        d.remove();
        resolve(answer);
      }
      d.addEventListener("click", function (e) {
        var b = e.target.closest("button[value]");
        if (b) finish(b.value === "yes");
      });
      d.addEventListener("cancel", function (e) { e.preventDefault(); finish(false); });   // Esc
      document.body.appendChild(d);
      d.showModal();
    });
  }

  /* Run a redraw and put keyboard focus back on the control that triggered it. */
  function keepFocus(redraw) {
    var a = document.activeElement, sel = null;
    if (a && a.dataset && a.dataset.act) {
      sel = '[data-act="' + a.dataset.act + '"]' + (a.dataset.item ? '[data-item="' + a.dataset.item + '"]' : "");
    }
    var scope = a && a.closest ? a.closest("dialog, main") : null;
    redraw();
    if (!sel) return;
    var el = (scope && scope.isConnected ? scope : document).querySelector(sel) ||
      (a.dataset.item ? document.querySelector('[data-item="' + a.dataset.item + '"][data-act]') : null);
    if (el) el.focus({ preventScroll: true });
  }

  P.ui = {
    icon: icon, esc: esc, money: money, grams: grams, dist: dist, dur: dur, when: when,
    toast: toast, ask: ask, keepFocus: keepFocus
  };
})();
