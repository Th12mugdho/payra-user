#!/usr/bin/env python3
"""
Build the web model of the Payra drone from the Gazebo simulation package.

    python tools/build_drone_model.py "D:/Claude Code/Payra"            # Design Approach B (the default)
    python tools/build_drone_model.py "D:/Claude Code/Payra" --approach A

Reads models/Payra_Models/approach_<X>/model.full.sdf and the STL meshes it names, keeps each part's
pose and colour from the SDF, thins the CAD meshes down to what a browser needs (about 45 000
triangles instead of 1.1 million), and writes

    customer/assets/payra/payra-<x>.glb     the model: one node per part, rotors and payload movable
    customer/assets/payra/payra-<x>.json    what the pages need to animate it (rotor directions, winch)

The model stays in Gazebo's frame (x forward, y left, z up, metres) so the numbers in the SDF and in
the JSON can be compared directly. Needs:  pip install trimesh fast-simplification
"""
import argparse
import json
import math
import struct
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import logging

import numpy as np
import trimesh

logging.getLogger("trimesh").setLevel(logging.CRITICAL)        # it reports its own fall-backs as errors

try:
    import fast_simplification
except ImportError:                                    # still works, only bigger
    fast_simplification = None

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "customer" / "assets" / "payra"

# triangles kept per part (the CAD has up to 92 000 each)
BUDGET = {"center_body": 9000, "upper_deck": 5000, "front_arms": 5000, "rear_arms": 5000, "landing_gear": 4000,
          "winch": 1500, "motor": 1100, "rotor": 900, "payload": 4000}
CREASE = math.radians(32)                              # sharper edges than this stay sharp


def floats(text, n):
    v = [float(x) for x in (text or "").split()]
    return (v + [0.0] * n)[:n]


def pose_matrix(text):
    x, y, z, r, p, w = floats(text, 6)
    m = trimesh.transformations.euler_matrix(r, p, w, "sxyz")   # SDF: fixed-axis roll, pitch, yaw
    m[:3, 3] = [x, y, z]
    return m


def colour(material):
    d = material.find("diffuse") if material is not None else None
    r, g, b, a = floats(d.text if d is not None else "0.5 0.5 0.5 1", 4)
    return [r, g, b, a or 1.0]


def load_mesh(path, scale, transform, budget):
    m = trimesh.load(str(path), force="mesh", process=True)
    if scale is not None:
        m.apply_scale(scale)
    m.apply_transform(transform)
    v, f = np.asarray(m.vertices, np.float64), np.asarray(m.faces, np.int64)
    if fast_simplification and len(f) > budget:
        v, f = fast_simplification.simplify(v, f, target_reduction=1 - budget / len(f), agg=6)
    m = trimesh.Trimesh(v, f, process=True)
    m.remove_unreferenced_vertices()
    try:
        m = trimesh.graph.smooth_shade(m, angle=CREASE)          # split vertices along hard edges only
    except Exception:
        pass
    return m


def kind(name):
    for k in ("center_body", "upper_deck", "front_arms", "rear_arms", "landing_gear", "winch", "motor"):
        if k in name:
            return k
    return "motor"


def build(root, approach):
    sdf_path = root / "models" / "Payra_Models" / f"approach_{approach}" / "model.full.sdf"
    meshes_dir = root / "models" / "Payra_Models"
    sdf = ET.parse(sdf_path).getroot()
    model = sdf.find("model")

    def mesh_file(uri):
        return meshes_dir / uri.replace("model://payra/", "")

    parts, rotors, payload = [], [], None
    links = {l.get("name"): l for l in model.findall("link")}

    base = links["base_link"]
    for vis in base.findall("visual"):
        mesh = vis.find("geometry/mesh")
        if mesh is None:
            continue
        uri = mesh.findtext("uri")
        sc = mesh.findtext("scale")
        name = vis.get("name").replace("fx_", "").replace("_visual", "").replace("_opaque", "")
        tf = pose_matrix(vis.findtext("pose"))
        m = load_mesh(mesh_file(uri), floats(sc, 3) if sc else None, tf, BUDGET[kind(name)])
        parts.append({"name": name, "mesh": m, "colour": colour(vis.find("material")), "metal": 0.35 if "winch" in name or "deck" in name else 0.15})

    directions = {}
    for plug in model.findall("plugin"):
        if plug.findtext("linkName") and plug.findtext("turningDirection"):
            directions[plug.findtext("linkName")] = plug.findtext("turningDirection")
    for name, link in sorted(links.items()):
        if not name.startswith("rotor_"):
            continue
        vis = link.find("visual")
        mesh = vis.find("geometry/mesh")
        m = load_mesh(mesh_file(mesh.findtext("uri")), None, pose_matrix(vis.findtext("pose")), BUDGET["rotor"])
        at = floats(link.findtext("pose"), 6)
        rotors.append({"name": name, "mesh": m, "colour": colour(vis.find("material")), "at": at[:3],
                       "dir": directions.get(name, "cw"), "radius": float(np.max(np.linalg.norm(m.vertices[:, :2], axis=1)))})

    pl = links.get("delivery_payload")
    if pl is not None:
        at = floats(pl.findtext("pose"), 6)[:3]
        for vis in pl.findall("visual"):
            mesh = vis.find("geometry/mesh")
            if mesh is None:
                continue
            sc = mesh.findtext("scale")
            m = load_mesh(mesh_file(mesh.findtext("uri")), floats(sc, 3) if sc else None, pose_matrix(vis.findtext("pose")), BUDGET["payload"])
            box = pl.find("collision/geometry/box/size")
            payload = {"name": "payload", "mesh": m, "colour": colour(vis.find("material")), "at": at,
                       "size": floats(box.text, 3) if box is not None else None}

    winch = {}
    for plug in model.findall("plugin"):
        if "Winch" in (plug.get("name") or "") and plug.findtext("anchor"):
            winch = {"anchor": floats(plug.findtext("anchor"), 3), "initial_length": float(plug.findtext("initial_length") or 0.165),
                     "max_length": float(plug.findtext("max_length") or 10), "max_payout_speed": float(plug.findtext("max_payout_speed") or 0.15)}
    return parts, rotors, payload, winch


# ---------------------------------------------------------------- a small, plain glTF 2.0 binary writer
def write_glb(path, parts, rotors, payload, meta):
    blob, views, accessors, meshes, materials, nodes = bytearray(), [], [], [], [], []

    def add_view(data, target):
        while len(blob) % 4:
            blob.append(0)
        views.append({"buffer": 0, "byteOffset": len(blob), "byteLength": len(data), "target": target})
        blob.extend(data)
        return len(views) - 1

    def add_mesh(name, m, rgba, metal):
        v = np.asarray(m.vertices, np.float32)
        n = np.asarray(m.vertex_normals, np.float32)
        f = np.asarray(m.faces)
        idx_type, idx = (5123, f.astype(np.uint16)) if len(v) < 65536 else (5125, f.astype(np.uint32))
        pv = add_view(v.tobytes(), 34962)
        nv = add_view(n.tobytes(), 34962)
        iv = add_view(idx.tobytes(), 34963)
        accessors.append({"bufferView": pv, "componentType": 5126, "count": len(v), "type": "VEC3",
                          "min": v.min(0).tolist(), "max": v.max(0).tolist()})
        accessors.append({"bufferView": nv, "componentType": 5126, "count": len(n), "type": "VEC3"})
        accessors.append({"bufferView": iv, "componentType": idx_type, "count": int(f.size), "type": "SCALAR"})
        materials.append({"name": name, "pbrMetallicRoughness": {"baseColorFactor": [round(c, 4) for c in rgba],
                                                                  "metallicFactor": metal, "roughnessFactor": 0.55}})
        meshes.append({"name": name, "primitives": [{"attributes": {"POSITION": len(accessors) - 3, "NORMAL": len(accessors) - 2},
                                                     "indices": len(accessors) - 1, "material": len(materials) - 1}]})
        return len(meshes) - 1

    children = []
    for p in parts:
        nodes.append({"name": p["name"], "mesh": add_mesh(p["name"], p["mesh"], p["colour"], p["metal"])})
        children.append(len(nodes) - 1)
    for r in rotors:
        nodes.append({"name": r["name"], "mesh": add_mesh(r["name"], r["mesh"], r["colour"], 0.1), "translation": r["at"]})
        children.append(len(nodes) - 1)
    if payload:
        nodes.append({"name": "payload", "mesh": add_mesh("payload", payload["mesh"], payload["colour"], 0.1), "translation": payload["at"]})
        children.append(len(nodes) - 1)
    nodes.append({"name": "payra", "children": children, "extras": meta})
    gltf = {"asset": {"version": "2.0", "generator": "Payra build_drone_model.py"}, "scene": 0,
            "scenes": [{"nodes": [len(nodes) - 1]}], "nodes": nodes, "meshes": meshes, "materials": materials,
            "accessors": accessors, "bufferViews": views, "buffers": [{"byteLength": len(blob)}]}
    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    blob += b"\0" * (-len(blob) % 4)
    out = struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(blob))
    out += struct.pack("<II", len(js), 0x4E4F534A) + js + struct.pack("<II", len(blob), 0x004E4942) + bytes(blob)
    path.write_bytes(out)
    return len(out)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[1], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("payra_sim", help="the Payra Gazebo package (the folder holding models/Payra_Models)")
    ap.add_argument("--approach", default="B", choices=["A", "B"])
    a = ap.parse_args()
    root = Path(a.payra_sim)
    if not (root / "models" / "Payra_Models").is_dir():
        sys.exit(f"{root} does not hold models/Payra_Models")
    if fast_simplification is None:
        print("fast-simplification is not installed: the model will be full size (pip install fast-simplification)")
    parts, rotors, payload, winch = build(root, a.approach)
    tris = sum(len(p["mesh"].faces) for p in parts + rotors + ([payload] if payload else []))
    meta = {"approach": a.approach, "frame": "Gazebo body frame: x forward, y left, z up, metres",
            "source": f"models/Payra_Models/approach_{a.approach}/model.full.sdf",
            "rotors": [{"name": r["name"], "at": [round(x, 6) for x in r["at"]], "dir": r["dir"], "radius": round(r["radius"], 4)} for r in rotors],
            "payload": {"at": [round(x, 6) for x in payload["at"]], "size": payload["size"]} if payload else None,
            "winch": winch, "triangles": tris}
    OUT.mkdir(parents=True, exist_ok=True)
    name = f"payra-{a.approach.lower()}"
    size = write_glb(OUT / f"{name}.glb", parts, rotors, payload, meta)
    (OUT / f"{name}.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    print(f"{name}.glb: {len(parts)} parts, {len(rotors)} rotors, payload {'yes' if payload else 'no'}, {tris} triangles, {size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
