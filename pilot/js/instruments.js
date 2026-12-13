/* Payra pilot station: the instruments. Each one is drawn once and then only moved, so updating
   ten times a second costs almost nothing.
     Payra.instruments.attitude(svg)  -> { update(roll, pitch) }                 degrees
     Payra.instruments.compass(svg)   -> { update(heading, homeBrg, wpBrg) }     degrees, bearings may be null
     Payra.instruments.pose(canvas)   -> { draw(drone, twin) }                   3D view behind the drone */
(function () {
  "use strict";
  var NS = "http://www.w3.org/2000/svg", RAD = Math.PI / 180;

  function el(tag, attrs, parent) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  /* ---------------------------------------------------------------- artificial horizon */
  function attitude(svg) {
    var K = 1.55;                                                  // pixels per degree of pitch
    var defs = el("defs", {}, svg);
    var sky = el("linearGradient", { id: "attSky", x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    el("stop", { offset: "0", "stop-color": "#1b4c9e" }, sky); el("stop", { offset: "1", "stop-color": "#4f97ea" }, sky);
    var gnd = el("linearGradient", { id: "attGround", x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    el("stop", { offset: "0", "stop-color": "#8a5d32" }, gnd); el("stop", { offset: "1", "stop-color": "#45301b" }, gnd);
    var clip = el("clipPath", { id: "attClip" }, defs);
    el("circle", { r: 57 }, clip);
    var face = el("g", { "clip-path": "url(#attClip)" }, svg);
    var horizon = el("g", {}, face);
    el("rect", { x: -220, y: -440, width: 440, height: 440, class: "att-sky" }, horizon);
    el("rect", { x: -220, y: 0, width: 440, height: 440, class: "att-ground" }, horizon);
    el("line", { x1: -220, y1: 0, x2: 220, y2: 0, class: "att-horizon" }, horizon);
    var ladder = el("g", { class: "att-ladder" }, horizon);
    for (var p = -40; p <= 40; p += 5) {
      if (!p) continue;
      var y = -p * K, w = p % 10 ? 7 : 15;
      el("line", { x1: -w, y1: y, x2: w, y2: y }, ladder);
      if (p % 10 === 0) {
        el("text", { x: w + 3, y: y + 2 }, ladder).textContent = Math.abs(p);
        el("text", { x: -w - 11, y: y + 2 }, ladder).textContent = Math.abs(p);
      }
    }
    el("circle", { r: 57, class: "att-ring" }, svg);
    var scale = el("g", { class: "att-scale" }, svg);
    [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60].forEach(function (a) {
      var r2 = a % 30 === 0 ? 47 : 51, t = (a - 90) * RAD;
      el("line", { x1: 57 * Math.cos(t), y1: 57 * Math.sin(t), x2: r2 * Math.cos(t), y2: r2 * Math.sin(t) }, scale);
    });
    var pointer = el("path", { d: "M0 -46 L-4.5 -38 L4.5 -38 Z", class: "att-pointer" }, svg);
    el("path", { d: "M-32 1 H-13 L-7 7 M32 1 H13 L7 7", class: "att-plane" }, svg);
    el("circle", { r: 2.3, class: "att-dot" }, svg);
    return {
      update: function (roll, pitch) {
        roll = roll || 0;
        pitch = Math.max(-40, Math.min(40, pitch || 0));
        horizon.setAttribute("transform", "rotate(" + (-roll).toFixed(1) + ") translate(0 " + (pitch * K).toFixed(1) + ")");
        pointer.setAttribute("transform", "rotate(" + (-roll).toFixed(1) + ")");
      }
    };
  }

  /* ---------------------------------------------------------------- compass rose */
  function compass(svg) {
    el("circle", { r: 70, class: "cmp-face" }, svg);
    var rose = el("g", {}, svg);
    for (var a = 0; a < 360; a += 5) {
      var major = a % 30 === 0, t = (a - 90) * RAD, r2 = major ? 58 : a % 10 ? 65 : 62;
      el("line", { x1: 69 * Math.cos(t), y1: 69 * Math.sin(t), x2: r2 * Math.cos(t), y2: r2 * Math.sin(t), class: "cmp-tick" + (major ? " major" : "") }, rose);
      if (major) {
        var name = { 0: "N", 90: "E", 180: "S", 270: "W" }[a], x = 47 * Math.cos(t), y = 47 * Math.sin(t);
        var txt = el("text", { x: x.toFixed(1), y: y.toFixed(1), class: "cmp-label" + (name ? (a === 0 ? " n" : "") : " minor"),
                               transform: "rotate(" + a + " " + x.toFixed(1) + " " + y.toFixed(1) + ")" }, rose);
        txt.textContent = name || String(a / 10);
      }
    }
    var home = el("path", { d: "M0 -69 L-5.5 -59 L5.5 -59 Z", class: "cmp-home" }, rose);   // points out at home
    var wp = el("circle", { cx: 0, cy: -63.5, r: 4.2, class: "cmp-wp" }, rose);
    el("path", { d: "M0 -69 L-5.5 -79 L5.5 -79 Z", class: "cmp-lubber" }, svg);                // the heading mark
    el("path", { d: "M0 -16 L11 13 L0 7 L-11 13 Z", class: "cmp-plane" }, svg);
    return {
      update: function (heading, homeBrg, wpBrg) {
        rose.setAttribute("transform", "rotate(" + (-(heading || 0)).toFixed(1) + ")");
        home.style.display = homeBrg == null ? "none" : "";
        if (homeBrg != null) home.setAttribute("transform", "rotate(" + homeBrg.toFixed(1) + ")");
        wp.style.display = wpBrg == null ? "none" : "";
        if (wpBrg != null) wp.setAttribute("transform", "rotate(" + wpBrg.toFixed(1) + ")");
      }
    };
  }

  /* ---------------------------------------------------------------- 3D pose, seen from behind */
  var ARMS = [], ROTOR = [];
  for (var k = 0; k < 6; k++) ARMS.push(60 * k * RAD);   // Hexarotor +: a rotor straight ahead, as the twin
  for (var j = 0; j <= 16; j++) ROTOR.push(j / 16 * Math.PI * 2);

  /* body frame (forward, right, down) -> north, east, down, by yaw, pitch, roll (degrees) */
  function rotate(p, roll, pitch, yaw) {
    var cr = Math.cos(roll * RAD), sr = Math.sin(roll * RAD), cp = Math.cos(pitch * RAD), sp = Math.sin(pitch * RAD), cy = Math.cos(yaw * RAD), sy = Math.sin(yaw * RAD);
    var x = p[0], y = p[1], z = p[2];
    var y1 = y * cr - z * sr, z1 = y * sr + z * cr;               // roll about forward
    var x2 = x * cp + z1 * sp, z2 = -x * sp + z1 * cp;            // pitch about right
    return [x2 * cy - y1 * sy, x2 * sy + y1 * cy, z2];            // yaw about down
  }

  function pose(canvas) {
    var ctx = canvas.getContext("2d"), EL = 24 * RAD, D = 5.5;
    function size() {
      var r = window.devicePixelRatio || 1, w = canvas.clientWidth || 300, h = canvas.clientHeight || 160;
      if (canvas.width !== Math.round(w * r) || canvas.height !== Math.round(h * r)) { canvas.width = Math.round(w * r); canvas.height = Math.round(h * r); }
      return { w: canvas.width, h: canvas.height, r: r };
    }
    /* north/east/down relative to the camera target -> screen; the camera sits behind the drone, looking along camYaw */
    function project(ned, camYaw, s) {
      var c = Math.cos(camYaw * RAD), sn = Math.sin(camYaw * RAD);
      var fwd = ned[0] * c + ned[1] * sn, right = -ned[0] * sn + ned[1] * c, up = -ned[2];
      var depth = fwd * Math.cos(EL) - up * Math.sin(EL), sy = -(up * Math.cos(EL) + fwd * Math.sin(EL));
      var k = D / (D + depth + 2.2) * s.h * 0.36;
      return [s.w / 2 + right * k, s.h * 0.44 + sy * k, k];
    }
    function drone(s, camYaw, offset, att, style) {
      var roll = att.roll || 0, pitch = att.pitch || 0, yaw = att.heading || 0, R = 1.0;
      var T = function (p) { var q = rotate(p, roll, pitch, yaw); return project([q[0] + offset[0], q[1] + offset[1], q[2] + offset[2]], camYaw, s); };
      ctx.lineCap = "round"; ctx.lineJoin = "round";
      ctx.setLineDash(style.dash || []);
      var c = T([0, 0, 0]);
      ARMS.forEach(function (a) {
        var end = [Math.cos(a) * R, Math.sin(a) * R, 0], e = T(end);
        ctx.strokeStyle = style.arm; ctx.lineWidth = 2.2 * s.r;
        ctx.beginPath(); ctx.moveTo(c[0], c[1]); ctx.lineTo(e[0], e[1]); ctx.stroke();
        ctx.beginPath();
        ROTOR.forEach(function (t, i) {
          var q = T([end[0] + Math.cos(t) * 0.42, end[1] + Math.sin(t) * 0.42, -0.05]);
          if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]);
        });
        ctx.fillStyle = style.rotorFill; ctx.fill();
        ctx.lineWidth = 1.3 * s.r; ctx.strokeStyle = style.rotor; ctx.stroke();
      });
      var nose = T([1.25, 0, 0]), nl = T([0.75, -0.18, 0]), nr = T([0.75, 0.18, 0]);
      ctx.setLineDash([]);
      ctx.fillStyle = style.nose; ctx.beginPath(); ctx.moveTo(nose[0], nose[1]); ctx.lineTo(nl[0], nl[1]); ctx.lineTo(nr[0], nr[1]); ctx.closePath(); ctx.fill();
      ctx.fillStyle = style.body; ctx.beginPath(); ctx.arc(c[0], c[1], 0.3 * c[2], 0, Math.PI * 2); ctx.fill();
      if (style.bodyLine) { ctx.strokeStyle = style.bodyLine; ctx.lineWidth = 1.4 * s.r; ctx.stroke(); }
      return c;
    }
    return {
      draw: function (st, twin) {
        var s = size();
        ctx.clearRect(0, 0, s.w, s.h);
        var cam = st.heading || 0, alt = Math.max(0, st.alt || 0);
        var groundDown = 0.5 + Math.min(alt, 60) / 60 * 2.4;      // the ground, squeezed so 60 m still fits
        /* ground grid that slides under the drone as it flies */
        ctx.strokeStyle = "rgba(120,150,190,.18)"; ctx.lineWidth = 1 * s.r;
        for (var g = -6; g <= 6; g++) {
          var a1 = project([-3, g, groundDown], cam, s), a2 = project([9, g, groundDown], cam, s);
          ctx.beginPath(); ctx.moveTo(a1[0], a1[1]); ctx.lineTo(a2[0], a2[1]); ctx.stroke();
          var b1 = project([g + 3, -6, groundDown], cam, s), b2 = project([g + 3, 6, groundDown], cam, s);
          ctx.beginPath(); ctx.moveTo(b1[0], b1[1]); ctx.lineTo(b2[0], b2[1]); ctx.stroke();
        }
        var sh = project([0, 0, groundDown], cam, s);
        ctx.fillStyle = "rgba(0,0,0,.45)"; ctx.beginPath(); ctx.ellipse(sh[0], sh[1], 1.3 * sh[2], 0.45 * sh[2], 0, 0, Math.PI * 2); ctx.fill();
        /* the tether and the box, scaled to the same squeezed height */
        if ((st.tether || 0) > 0.05 && alt > 0.1) {
          var down = Math.min(groundDown, st.tether / Math.max(alt, 0.1) * groundDown);
          var top = project([0, 0, 0.12], cam, s), box = project([0, 0, down], cam, s);
          ctx.strokeStyle = "rgba(255,255,255,.8)"; ctx.lineWidth = 1.2 * s.r; ctx.setLineDash([]);
          ctx.beginPath(); ctx.moveTo(top[0], top[1]); ctx.lineTo(box[0], box[1]); ctx.stroke();
          ctx.fillStyle = "#ffc928"; ctx.fillRect(box[0] - 0.22 * box[2], box[1], 0.44 * box[2], 0.3 * box[2]);
        }
        if (twin && twin.offset) {
          drone(s, cam, twin.offset, twin, { arm: "rgba(52,214,230,.9)", rotor: "#34d6e6", rotorFill: "rgba(52,214,230,.08)", nose: "#34d6e6",
                                             body: "rgba(52,214,230,.25)", bodyLine: "#34d6e6", dash: [3 * s.r, 3 * s.r] });
        }
        drone(s, cam, [0, 0, 0], st, { arm: "#dfe6f2", rotor: "#0b1220", rotorFill: "rgba(255,255,255,.9)", nose: "#ffc928", body: "#0b1220", bodyLine: "#fff" });
      }
    };
  }

  window.Payra = window.Payra || {};
  Payra.instruments = { attitude: attitude, compass: compass, pose: pose };
})();
