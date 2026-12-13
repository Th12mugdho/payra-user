/* Payra: the drone in 3D, shared by the customer, operator and pilot sites.

   The model is the team's own Gazebo model of Design Approach B (the Payra hexacopter with the compact
   Bbox payload): assets/payra/payra-b.glb, made from the simulation package's SDF and STL meshes by
   tools/build_drone_model.py, in Gazebo's body frame (x forward, y left, z up, metres).

     var view = Payra.drone3d.create(element, { pad: "aruco:0" | "pad" | null, light: true|false, fog: colour, touch: true|false,
                                                payload: false });   // payload: false draws the drone without its box and tether
     view.set({ roll, pitch, heading, alt, armed, throttle, tether, vn, ve, vd, n, e });   // degrees, metres, m/s
     view.twin({ dn, de, dd, roll, pitch, heading, tether } | null);                       // the digital twin's pose
     view.camera("chase" | "side" | "top");   view.dispose();

   n and e place the drone relative to the pad (metres north and east of it); without them the drone's
   position is carried forward from its velocity. Everything moves smoothly between telemetry updates:
   rotors spin with the throttle, and the box swings on its tether like a pendulum.

   three.js is loaded on first use from a CDN; when it (or WebGL) is unavailable, create() returns null
   and the page keeps its 2D view. */
(function () {
  "use strict";
  var P = window.Payra = window.Payra || {};
  var THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.min.js";
  var SCRIPT = (document.currentScript && document.currentScript.src) || location.href;
  var MODEL_URL = new URL("../assets/payra/payra-b.glb", SCRIPT).href;
  var G = 9.81, RAD = Math.PI / 180;
  var libP = null, modelP = null;

  function webgl() {
    try { var c = document.createElement("canvas"); return !!(window.WebGLRenderingContext && (c.getContext("webgl2") || c.getContext("webgl"))); }
    catch (e) { return false; }
  }
  function lib() { return libP || (libP = import(THREE_URL)); }

  /* ---------------------------------------------------------------- the model file (plain glTF 2.0 binary) */
  function loadModel(T) {
    if (modelP) return modelP;
    modelP = fetch(MODEL_URL).then(function (r) {
      if (!r.ok) throw new Error("model " + r.status);
      return r.arrayBuffer();
    }).then(function (buf) {
      var dv = new DataView(buf);
      if (dv.getUint32(0, true) !== 0x46546C67) throw new Error("not a glb");
      var jsonLen = dv.getUint32(12, true);
      var gl = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen)));
      var bin = 20 + jsonLen + 8;
      var acc = function (i) {
        var a = gl.accessors[i], v = gl.bufferViews[a.bufferView];
        var C = a.componentType === 5126 ? Float32Array : a.componentType === 5123 ? Uint16Array : Uint32Array;
        return new C(buf, bin + (v.byteOffset || 0) + (a.byteOffset || 0), a.count * (a.type === "VEC3" ? 3 : 1));
      };
      var root = gl.nodes[gl.scenes[0].nodes[0]], parts = [], minZ = 0;
      root.children.forEach(function (ni) {
        var node = gl.nodes[ni], prim = gl.meshes[node.mesh].primitives[0], mat = gl.materials[prim.material];
        var geo = new T.BufferGeometry();
        geo.setAttribute("position", new T.BufferAttribute(acc(prim.attributes.POSITION), 3));
        geo.setAttribute("normal", new T.BufferAttribute(acc(prim.attributes.NORMAL), 3));
        geo.setIndex(new T.BufferAttribute(acc(prim.indices), 1));
        geo.computeBoundingBox();
        var at = node.translation || [0, 0, 0];
        if (!/^rotor_|^payload$/.test(node.name)) minZ = Math.min(minZ, geo.boundingBox.min.z + at[2]);
        parts.push({ name: node.name, geo: geo, at: at, rgba: mat.pbrMetallicRoughness.baseColorFactor,
                     metal: mat.pbrMetallicRoughness.metallicFactor, rough: mat.pbrMetallicRoughness.roughnessFactor });
      });
      return { meta: root.extras || {}, parts: parts, gear: -minZ };
    });
    modelP.catch(function () { modelP = null; });
    return modelP;
  }

  /* ---------------------------------------------------------------- textures drawn on the spot */
  function canvasTex(T, w, h, draw, repeat) {
    var c = document.createElement("canvas");
    c.width = w; c.height = h;
    draw(c.getContext("2d"), w, h);
    var t = new T.CanvasTexture(c);
    t.colorSpace = T.SRGBColorSpace;
    t.anisotropy = 4;
    if (repeat) { t.wrapS = t.wrapT = T.RepeatWrapping; }
    return t;
  }
  // A square line grid whose lines fade into the ground with distance, so it has no visible edge.
  function fadeGrid(T, size, step, colour, opacity) {
    var half = size / 2, n = Math.round(size / step), seg = 24, pos = [], col = [], c = new T.Color(colour);
    var shade = function (x, z) {                          // full colour near the drone, transparent at the edge
      var d = Math.hypot(x, z) / half, k = d < 0.3 ? 0 : Math.min(1, (d - 0.3) / 0.7);
      return [c.r, c.g, c.b, opacity * (1 - k * k * (3 - 2 * k))];
    };
    for (var i = 0; i <= n; i++) {
      var a = -half + i * step;
      for (var j = 0; j < seg; j++) {
        var b0 = -half + size * j / seg, b1 = -half + size * (j + 1) / seg;
        [[a, b0, a, b1], [b0, a, b1, a]].forEach(function (l) {
          pos.push(l[0], 0, l[1], l[2], 0, l[3]);
          col.push.apply(col, shade(l[0], l[1])); col.push.apply(col, shade(l[2], l[3]));
        });
      }
    }
    var geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
    geo.setAttribute("color", new T.Float32BufferAttribute(col, 4));
    return new T.LineSegments(geo, new T.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, fog: true }));
  }
  function padTex(T, kind) {
    var m = /^aruco:(\d+)$/.exec(kind || ""), A = P.aruco;
    return canvasTex(T, 512, 512, function (g, w) {
      g.fillStyle = "#f4f4f0"; g.fillRect(0, 0, w, w);
      if (m && A) {                                         // the customer's own marker: black square on a white sheet
        var grid = A.grid(+m[1]), n = grid.length, s = w * 0.8 / n, o = w * 0.1;
        g.fillStyle = "#0b0b0b";
        for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) if (!grid[r][c]) g.fillRect(o + c * s, o + r * s, Math.ceil(s), Math.ceil(s));
      } else {                                              // a landing pad
        g.fillStyle = "#2a3140"; g.beginPath(); g.arc(w / 2, w / 2, w * 0.46, 0, 7); g.fill();
        g.strokeStyle = "#ffc928"; g.lineWidth = w * 0.035; g.beginPath(); g.arc(w / 2, w / 2, w * 0.36, 0, 7); g.stroke();
        g.fillStyle = "#ffffff"; g.font = "bold " + (w * 0.42) + "px system-ui, sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
        g.fillText("H", w / 2, w / 2 + w * 0.02);
      }
    });
  }
  function blobTex(T) {
    return canvasTex(T, 128, 128, function (g, w) {
      var r = g.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
      r.addColorStop(0, "rgba(0,0,0,.55)"); r.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = r; g.fillRect(0, 0, w, w);
    });
  }

  /* ---------------------------------------------------------------- one view */
  function create(el, opt) {
    opt = opt || {};
    if (!webgl()) return null;
    var api = { ok: false }, alive = true, T, R, scene, cam, craft, model, rotors = [], discs = [], payload, tether, ghost, ghostLine, ghostBox, ghostRope, arrowFC, arrowTwin, ghostReach = 2;
    var blob, ground, pad, sun, M, raf = 0, last = 0, visible = true;
    var target = { roll: 0, pitch: 0, heading: 0, alt: 0, armed: false, throttle: 0, tether: 0, vn: 0, ve: 0, vd: 0, n: null, e: null };
    var cur = { roll: 0, pitch: 0, heading: 0, alt: 0, n: 0, e: 0, spin: 0, tether: 0 };
    var quiet = 0, twinT = null, swing = null, view = opt.view || "chase", orbit = { az: 0, el: 16 * RAD, dist: 0 }, drag = null, seen = false;

    api.set = function (s) {
      if (!s) return;
      for (var k in s) if (s[k] != null && k in target) target[k] = s[k];
      if (s.n == null) target.n = null;
      if (!seen) {                                          // first fix: jump there instead of flying in
        seen = true;
        cur.roll = target.roll; cur.pitch = target.pitch; cur.heading = target.heading; cur.alt = target.alt;
        cur.n = target.n || 0; cur.e = target.e || 0; cur.tether = target.tether;
      }
      wake();
    };
    api.twin = function (t) { twinT = t || null; wake(); };
    api.debug = function () {                                // for tests and the browser console
      return { cur: cur, target: target, view: view, swing: swing && { p: swing.p.toArray(), v: swing.v.toArray() },
               cam: cam && cam.position.toArray(), craft: craft && craft.position.toArray(), frames: R ? R.info.render.frame : 0, visible: visible, raf: !!raf };
    };
    api.camera = function (v) { view = v; orbit.az = 0; orbit.dist = 0; wake(); };
    api.dispose = function () {
      alive = false; cancelAnimationFrame(raf);
      if (R) { R.dispose(); if (R.domElement.parentNode) R.domElement.parentNode.removeChild(R.domElement); }
      if (io) io.disconnect();
      if (ro) ro.disconnect();
    };
    api.ready = lib().then(function (three) { T = three; return loadModel(T); }).then(function (m) {
      if (!alive) return false;
      M = m; build(); api.ok = true; wake(); return true;
    });

    function mat(rgba, metal, rough) {
      return new T.MeshStandardMaterial({ color: new T.Color().setRGB(rgba[0], rgba[1], rgba[2]), metalness: metal, roughness: rough });
    }

    function instance(ghostly) {
      var fix = new T.Group(), parts = { rotors: [], discs: [], payload: null };
      fix.rotation.x = -Math.PI / 2;                        // Gazebo z-up to three.js y-up
      var gm = ghostly ? new T.MeshStandardMaterial({ color: 0x34d6e6, emissive: 0x0b5960, transparent: true, opacity: 0.32, depthWrite: false, roughness: 0.6 }) : null;
      M.parts.forEach(function (p) {
        var mesh = new T.Mesh(p.geo, gm || mat(p.rgba, p.metal, p.rough));
        mesh.castShadow = !ghostly;
        if (/^rotor_/.test(p.name)) {
          var hub = new T.Group();
          hub.position.set(p.at[0], p.at[1], p.at[2]);
          hub.add(mesh);
          var info = (M.meta.rotors || []).filter(function (r) { return r.name === p.name; })[0] || { dir: "cw", radius: 0.2 };
          hub.userData.dir = info.dir === "ccw" ? 1 : -1;     // seen from above, clockwise is negative about z
          var disc = new T.Mesh(new T.CircleGeometry(info.radius, 40), new T.MeshBasicMaterial({ color: ghostly ? 0x34d6e6 : 0x9aa6b8, transparent: true, opacity: 0, depthWrite: false, side: T.DoubleSide }));
          disc.position.z = 0.004;
          hub.add(disc);
          fix.add(hub);
          parts.rotors.push(hub); parts.discs.push(disc);
        } else if (p.name === "payload") {
          var box = new T.Group();
          box.add(mesh);                                    // the mesh's origin is the tether knot on the lid
          box.userData.at = p.at;
          parts.payload = box;
          var pfix = new T.Group();
          pfix.rotation.x = -Math.PI / 2;
          pfix.add(box);
          parts.payloadBody = new T.Group();                 // moved and turned like the drone's body group
          parts.payloadBody.add(pfix);
        } else {
          fix.add(mesh);
        }
      });
      var body = new T.Group();
      body.add(fix);
      return { body: body, fix: fix, parts: parts };
    }

    function build() {
      var light = !!opt.light;
      R = new T.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
      R.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      R.outputColorSpace = T.SRGBColorSpace;
      R.toneMapping = T.ACESFilmicToneMapping;
      R.toneMappingExposure = light ? 1.05 : 1.15;
      R.shadowMap.enabled = true;
      R.shadowMap.type = T.PCFSoftShadowMap;
      R.domElement.className = "d3-canvas";
      R.domElement.setAttribute("aria-hidden", "true");
      el.appendChild(R.domElement);

      scene = new T.Scene();
      scene.fog = new T.Fog(opt.fog != null ? opt.fog : light ? 0xe9eef5 : 0x0a111c, 60, 230);   // the colour behind the canvas
      cam = new T.PerspectiveCamera(38, 1, 0.1, 500);

      scene.add(new T.HemisphereLight(light ? 0xf3f6ff : 0xbfd2ff, light ? 0x7b8a6a : 0x1c2433, light ? 1.25 : 1.0));
      sun = new T.DirectionalLight(0xffffff, light ? 2.2 : 2.6);
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      var sc = sun.shadow.camera; sc.left = sc.bottom = -3; sc.right = sc.top = 3; sc.near = 0.5; sc.far = 80;
      sun.shadow.bias = -0.0006;
      scene.add(sun, sun.target);

      // the ground: a plain surface with line grids (1 m and 10 m), drawn as lines so they stay sharp at any angle
      var floor = new T.Mesh(new T.PlaneGeometry(2000, 2000), new T.MeshStandardMaterial({ color: light ? 0xdfe6d6 : 0x121b28, roughness: 1 }));
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      scene.add(floor);
      ground = new T.Group();
      ground.add(fadeGrid(T, 70, 1, light ? 0x6f7d63 : 0x5a7aa8, 0.22));         // 1 m lines close by
      ground.add(fadeGrid(T, 300, 10, light ? 0x56634b : 0x6f95cc, 0.55));       // 10 m lines further out
      ground.position.y = 0.02;
      scene.add(ground);
      if (opt.pad) {
        var size = /^aruco/.test(opt.pad) ? 0.508 / 0.8 : 1.6;   // a 20 inch marker on its sheet, or a 1.6 m pad
        pad = new T.Mesh(new T.PlaneGeometry(size, size), new T.MeshStandardMaterial({ map: padTex(T, opt.pad), roughness: 0.9 }));
        pad.rotation.x = -Math.PI / 2;
        pad.position.y = 0.004;
        pad.receiveShadow = true;
        scene.add(pad);
      }
      blob = new T.Mesh(new T.PlaneGeometry(1.6, 1.6), new T.MeshBasicMaterial({ map: blobTex(T), transparent: true, depthWrite: false }));
      blob.rotation.x = -Math.PI / 2;
      blob.position.y = 0.01;
      scene.add(blob);

      model = instance(false);
      craft = model.body;
      rotors = model.parts.rotors; discs = model.parts.discs; payload = opt.payload === false ? null : model.parts.payloadBody;
      scene.add(craft);
      if (payload) scene.add(payload);
      tether = new T.Mesh(new T.CylinderGeometry(0.006, 0.006, 1, 6), new T.MeshStandardMaterial({ color: light ? 0x222831 : 0xd9dee7, roughness: 0.8 }));
      tether.visible = false;
      scene.add(tether);

      var g = instance(true);
      ghost = g; ghost.body.visible = false;
      scene.add(ghost.body);
      ghostLine = new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(), new T.Vector3()]), new T.LineDashedMaterial({ color: 0x34d6e6, dashSize: 0.12, gapSize: 0.08 }));
      ghostLine.visible = false;
      scene.add(ghostLine);
      // the twin's box, where the simulator says it hangs
      var bs = (M.meta.payload && M.meta.payload.size) || [0.24, 0.275, 0.259];
      ghostBox = new T.Mesh(new T.BoxGeometry(bs[0], bs[2], bs[1]), new T.MeshStandardMaterial({ color: 0x34d6e6, emissive: 0x0b5960, transparent: true, opacity: 0.35, depthWrite: false }));
      ghostBox.userData.h = bs[2];
      ghostRope = new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(), new T.Vector3()]), new T.LineBasicMaterial({ color: 0x34d6e6, transparent: true, opacity: 0.7 }));
      ghostBox.visible = ghostRope.visible = false;
      scene.add(ghostBox, ghostRope);
      // when the twin sits on the drone, a second hexacopter turned a few degrees reads as one drone with twelve
      // arms; there the two headings are drawn instead, as flat arrows at the feet: the flight controller's, the twin's
      var reach = (M.meta.rotors || []).reduce(function (a, r) { return Math.max(a, Math.hypot(r.at[0], r.at[1]) + (r.radius || 0.2)); }, 0.8);
      arrowFC = arrow(reach + 0.4, light ? 0x2a3340 : 0xe8edf5);
      arrowTwin = arrow(reach + 0.4, 0x34d6e6);
      ghostReach = 2 * reach;
      scene.add(arrowFC, arrowTwin);

      if (opt.interactive !== false) controls(R.domElement);
      resize();
    }

    /* ---------------------------------------------------------------- camera handling */
    function controls(c) {
      c.style.touchAction = opt.touch === false ? "pan-y" : "none";     // touch: false leaves a finger free to scroll the page
      c.addEventListener("pointerdown", function (e) {
        if (opt.touch === false && e.pointerType === "touch") return;
        drag = { x: e.clientX, y: e.clientY, az: orbit.az, el: orbit.el }; c.setPointerCapture(e.pointerId); wake(); });
      c.addEventListener("pointermove", function (e) {
        if (!drag) return;
        orbit.az = drag.az - (e.clientX - drag.x) * 0.008;
        orbit.el = Math.max(-0.1, Math.min(1.45, drag.el + (e.clientY - drag.y) * 0.006));
        wake();
      });
      var up = function () { drag = null; };
      c.addEventListener("pointerup", up); c.addEventListener("pointercancel", up);
      c.addEventListener("wheel", function (e) { e.preventDefault(); orbit.dist = Math.max(-0.6, Math.min(4, orbit.dist + Math.sign(e.deltaY) * 0.12)); wake(); }, { passive: false });
      c.addEventListener("dblclick", function () { orbit.az = 0; orbit.el = 16 * RAD; orbit.dist = 0; wake(); });
    }
    var ro = window.ResizeObserver ? new ResizeObserver(function () { resize(); }) : null;
    if (ro) ro.observe(el);
    var io = window.IntersectionObserver ? new IntersectionObserver(function (es) { visible = es[0].isIntersecting; if (visible) wake(); }) : null;
    if (io) io.observe(el);
    function resize() {
      if (!R) return;
      var w = el.clientWidth || 300, h = el.clientHeight || 200;
      R.setSize(w, h, false);
      R.domElement.style.width = "100%"; R.domElement.style.height = "100%";
      cam.aspect = w / h; cam.updateProjectionMatrix();
      wake();
    }

    /* ---------------------------------------------------------------- animation */
    function wake() { quiet = performance.now(); if (!raf && alive && api.ok) { last = quiet; raf = requestAnimationFrame(frame); } }
    function ease(a, b, k) { return a + (b - a) * k; }
    function angle(a, b, k) { var d = ((b - a + 540) % 360) - 180; return a + d * k; }

    function frame(now) {
      raf = 0;
      if (!alive) return;
      var dt = Math.min(0.06, Math.max(0.001, (now - last) / 1000));
      last = now;
      step(dt);
      R.render(scene, cam);
      // keep drawing while anything moves; stop a moment after everything has settled
      var busy = target.armed || drag || swing || twinT || cur.spin > 0.5 || Math.abs(cur.alt - target.alt) > 0.01 ||
                 Math.abs(((target.heading - cur.heading + 540) % 360) - 180) > 0.2 || Math.abs(cur.roll - target.roll) > 0.1;
      if (busy) quiet = now;
      if (visible && !document.hidden && now - quiet < 1200) raf = requestAnimationFrame(frame);
    }

    var V3 = function (x, y, z) { return new T.Vector3(x, y, z); };
    function step(dt) {
      var k = 1 - Math.exp(-dt * 6);
      cur.roll = ease(cur.roll, target.roll, k);
      cur.pitch = ease(cur.pitch, target.pitch, k);
      cur.heading = angle(cur.heading, target.heading, k);
      cur.alt = ease(cur.alt, target.alt, 1 - Math.exp(-dt * 4));
      cur.tether = ease(cur.tether, target.tether, 1 - Math.exp(-dt * 5));
      // position: carried by the velocity, pulled towards the reported position when there is one
      cur.n += target.vn * dt; cur.e += target.ve * dt;
      if (target.n != null) { var kp = 1 - Math.exp(-dt * 2.5); cur.n = ease(cur.n, target.n, kp); cur.e = ease(cur.e, target.e, kp); }

      var gear = M.gear, y = Math.max(0, cur.alt) + gear;
      craft.position.set(0, y, 0);
      craft.rotation.set(cur.roll * RAD, Math.PI / 2 - cur.heading * RAD, cur.pitch * RAD, "YZX");
      craft.updateMatrixWorld(true);

      // the ground and the pad move under the drone, which stays at the centre of the view
      ground.position.set(-(cur.e % 10), 0.02, cur.n % 10);
      if (pad) pad.position.set(-cur.e, 0.004, cur.n);
      blob.position.set(0, 0.01, 0);
      var bs = 1 + Math.min(4, y * 0.12);
      blob.scale.set(bs, bs, 1);
      blob.material.opacity = Math.max(0, 0.9 - y * 0.035);

      // rotors
      var spin = target.armed ? 22 + Math.min(100, target.throttle || 0) * 0.32 : 0;
      cur.spin = ease(cur.spin, spin, 1 - Math.exp(-dt * (spin ? 3 : 1.2)));
      rotors.forEach(function (h, i) {
        h.rotation.z += h.userData.dir * cur.spin * dt;
        discs[i].material.opacity = Math.min(0.22, cur.spin / 150);
      });

      hang(dt);
      ghostStep(dt);

      // camera: behind the drone (chase), beside it (side) or above (top)
      var hd = cur.heading * RAD, fwd = V3(Math.sin(hd), 0, -Math.cos(hd));
      // with the box let down, frame the whole drop, from the drone down to the ground and the marker,
      // so the box's height reads against the ground it is coming down to. Not for the first metre: a landed drone
      // sitting on its box reports a few centimetres of tether, and that is no drop to frame.
      var drop = !!(payload && swing) && cur.tether > 1 && y < 40;
      var span = drop ? y + 0.6 : 0;
      var focus = V3(0, drop ? span * 0.5 : y, 0);
      var fit = drop ? (span * 0.5 + 2.4) / Math.tan(cam.fov * RAD / 2) : 0;
      var dist = Math.max(view === "top" ? 3.2 : 2.6, fit) * (1 + orbit.dist * 0.35);
      var elev = view === "top" ? 1.35 : drop ? Math.min(orbit.el, 0.05) : orbit.el, az = orbit.az + (view === "side" ? Math.PI / 2 : 0);
      var back = fwd.clone().multiplyScalar(-1).applyAxisAngle(V3(0, 1, 0), az);
      var want = focus.clone().add(back.multiplyScalar(dist * Math.cos(elev))).add(V3(0, dist * Math.sin(elev), 0));
      if (want.y < 0.25) want.y = 0.25;
      var thick = Math.max(1, dist / 4);                      // keep the tether visible from far off
      tether.scale.x = tether.scale.z = thick;
      cam.position.lerp(want, api._camInit ? 1 - Math.exp(-dt * 5) : 1);
      api._camInit = true;
      cam.lookAt(focus);

      sun.position.set(2.4, y + 14, 1.6);                     // high sun: the shadow falls close under the drone
      sun.target.position.set(0, Math.max(0, y - 2), 0);
    }

    // The box hangs from the winch: tied to the body while stowed, a pendulum once the tether is out.
    function hang(dt) {
      if (!payload) return;
      var meta = M.meta.winch || {}, anchorB = meta.anchor || [0, 0, -0.105], rest = meta.initial_length || 0.165;
      var L = rest + Math.max(0, cur.tether);
      var anchor = V3(anchorB[0], anchorB[1], anchorB[2]);
      model.fix.localToWorld(anchor);                       // the anchor, in the scene
      var box = model.parts.payload;
      if (cur.tether < 0.05) {
        swing = null;
        payload.position.copy(craft.position);
        payload.quaternion.copy(craft.quaternion);
        var at = box.userData.at;
        box.position.set(at[0], at[1], at[2]);
        tether.visible = false;
        return;
      }
      var vel = V3(target.ve, -target.vd, -target.vn);      // the drone's own motion; the scene holds it still
      if (!swing) {
        var start = V3(0, 0, -L).applyMatrix4(model.fix.matrixWorld);
        swing = { p: start, v: V3(0, 0, 0) };
      }
      var sub = 4, h = dt / sub;
      for (var i = 0; i < sub; i++) {
        swing.v.y -= G * h;
        swing.v.multiplyScalar(1 - 0.6 * h);                // air drag on the box
        swing.p.addScaledVector(swing.v, h);
        swing.p.x -= vel.x * h; swing.p.z -= vel.z * h;     // the world slides by as the drone flies
        var d = swing.p.clone().sub(anchor), r = d.length();
        if (r > L) {                                        // the tether is taut: stay on the sphere, lose the outward speed
          d.multiplyScalar(1 / r);
          swing.p.copy(anchor).addScaledVector(d, L);
          var out = swing.v.dot(d);
          if (out > 0) swing.v.addScaledVector(d, -out);
        }
        if (swing.p.y < 0.259) { swing.p.y = 0.259; if (swing.v.y < 0) swing.v.y = 0; swing.v.x *= 0.9; swing.v.z *= 0.9; }   // resting on the ground
      }
      box.position.set(0, 0, 0);
      payload.position.copy(swing.p);
      var dir = anchor.clone().sub(swing.p);
      var len = dir.length();
      dir.normalize();
      var yaw = new T.Quaternion().setFromAxisAngle(V3(0, 1, 0), Math.PI / 2 - cur.heading * RAD);
      payload.quaternion.setFromUnitVectors(V3(0, 1, 0), len > 0.05 ? dir : V3(0, 1, 0)).multiply(yaw);
      tether.visible = true;
      tether.position.copy(anchor).add(swing.p).multiplyScalar(0.5);
      tether.scale.set(1, len, 1);
      tether.quaternion.setFromUnitVectors(V3(0, 1, 0), dir);
    }

    // a flat arrow lying on the ground plane, pointing along the body's forward axis (+x, like the model)
    function arrow(len, colour) {
      function flat(len, w, hw, hl, r0, c, op, y) {             // the outline goes under the fill, so it reads on the pad and on the ground
        var s = new T.Shape();
        s.moveTo(r0, -w); s.lineTo(len - hl, -w); s.lineTo(len - hl, -hw); s.lineTo(len, 0);
        s.lineTo(len - hl, hw); s.lineTo(len - hl, w); s.lineTo(r0, w); s.closePath();
        var g = new T.ShapeGeometry(s);
        g.rotateX(-Math.PI / 2);
        // drawn over the model: the chase camera looks along the drone's heading, so its arrow lies behind the box
        var m = new T.Mesh(g, new T.MeshBasicMaterial({ color: c, transparent: true, opacity: op, depthWrite: false, depthTest: false, side: T.DoubleSide }));
        m.position.y = y;
        m.renderOrder = y > 0 ? 11 : 10;
        return m;
      }
      var a = new T.Group();
      a.add(flat(len + 0.05, 0.06, 0.17, 0.3, 0.09, 0x0a1220, 0.8, 0), flat(len, 0.035, 0.13, 0.26, 0.12, colour, 0.95, 0.002));
      a.visible = false;
      return a;
    }

    function ghostStep() {
      var t = twinT;
      ghostLine.visible = !!t;
      ghostBox.visible = ghostRope.visible = !!(opt.payload !== false && t && t.payload && (t.payload.dd || 0) > 0.45);
      if (!t) { ghost.body.visible = arrowFC.visible = arrowTwin.visible = false; return; }
      var off = V3(t.de || 0, -(t.dd || 0), -(t.dn || 0)), d = off.length();
      if (d > 5) off.multiplyScalar(5 / d);                 // far away: keep it in view, the panel says how far
      ghost.body.position.copy(craft.position).add(off);
      if (ghost.body.position.y < M.gear) ghost.body.position.y = M.gear;
      var th = t.heading != null ? t.heading : cur.heading;
      ghost.body.rotation.set((t.roll != null ? t.roll : cur.roll) * RAD, Math.PI / 2 - th * RAD,
                              (t.pitch != null ? t.pitch : cur.pitch) * RAD, "YZX");
      ghost.parts.rotors.forEach(function (h) { h.rotation.z += h.userData.dir * cur.spin * 0.016; });
      // apart: the twin is drawn as a see-through drone where it is. On top of the drone: only its heading.
      // against the telemetry's heading, not the drawn one: that eases round after a page load and would flash the arrows
      var apart = d > ghostReach, turned = Math.abs(((th - target.heading + 540) % 360) - 180) > 3;
      ghost.body.visible = apart;                              // in sync: one drone; the twin shows only when it disagrees
      arrowFC.visible = arrowTwin.visible = !apart && turned;
      if (arrowFC.visible) {
        arrowFC.position.set(craft.position.x, craft.position.y - M.gear + 0.03, craft.position.z);
        arrowFC.rotation.y = Math.PI / 2 - cur.heading * RAD;
        arrowTwin.position.set(ghost.body.position.x, ghost.body.position.y - M.gear + 0.035, ghost.body.position.z);
        arrowTwin.rotation.y = Math.PI / 2 - th * RAD;
      }
      var pos = ghostLine.geometry.attributes.position;
      pos.setXYZ(0, craft.position.x, craft.position.y, craft.position.z);
      pos.setXYZ(1, ghost.body.position.x, ghost.body.position.y, ghost.body.position.z);
      pos.needsUpdate = true;
      ghostLine.computeLineDistances();
      ghostLine.visible = apart;
      if (ghostBox.visible) {                                  // payload offset: metres north, east, down of the twin's body
        var knot = ghost.body.position.clone().add(V3(t.payload.de || 0, -(t.payload.dd || 0), -(t.payload.dn || 0)));
        if (knot.y < ghostBox.userData.h) knot.y = ghostBox.userData.h;
        ghostBox.position.copy(knot).add(V3(0, -ghostBox.userData.h / 2, 0));
        ghostBox.rotation.y = Math.PI / 2 - (t.heading != null ? t.heading : cur.heading) * RAD;
        var rp = ghostRope.geometry.attributes.position;
        rp.setXYZ(0, ghost.body.position.x, ghost.body.position.y - 0.1, ghost.body.position.z);
        rp.setXYZ(1, knot.x, knot.y, knot.z);
        rp.needsUpdate = true;
      }
    }

    return api;
  }

  P.drone3d = { create: create, supported: webgl, preload: function () { return lib().then(loadModel); } };
})();
