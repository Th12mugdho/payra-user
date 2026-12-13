#!/usr/bin/env python3
"""
Send an anti-theft alert from the drone's Raspberry Pi to the Payra operations bridge.
Standard library only, so it runs on a bare Raspberry Pi OS.

From the command line:
    python3 payra_alert.py --server http://192.168.1.20:8080 --key DRONE_KEY \\
        --lat 23.7699 --lon 90.4233 --tension 7.2 frame1.jpg frame2.jpg frame3.jpg

From the capture code (in place of the e-mail step):
    from payra_alert import send_alert
    send_alert("http://192.168.1.20:8080", DRONE_KEY, photos=["/tmp/f1.jpg", "/tmp/f2.jpg"],
               lat=lat, lon=lon, tension_kg=tension)

DRONE_KEY is printed by payra_bridge.py when it starts and kept in drone_key.txt beside it.
The server address is the operator's laptop as the Pi sees it (same Wi-Fi or hotspot, a VPN such as
Tailscale, or a public address).

What the bridge accepts: up to 12 photographs, JPEG or PNG, 4 MB each. Position and tension are
optional; without them the bridge uses the drone's last telemetry.
"""

import argparse
import base64
import json
import sys
import time
import urllib.error
import urllib.request


def send_alert(server, key, photos=(), lat=None, lon=None, tension_kg=None, note="", kind="tether_pull", order=None,
               tries=4, timeout=15):
    """Post one alert. photos: file paths or bytes. Returns the bridge's answer, or raises after the last try."""
    images = []
    for p in list(photos)[:12]:
        data = p if isinstance(p, (bytes, bytearray)) else open(p, "rb").read()
        images.append(base64.b64encode(bytes(data)).decode())
    body = {"kind": kind, "note": note, "photos": images}
    for name, value in (("lat", lat), ("lon", lon), ("tension_kg", tension_kg), ("order", order)):
        if value is not None:
            body[name] = value
    req = urllib.request.Request(server.rstrip("/") + "/api/alerts", data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "X-Payra-Drone-Key": key})
    last = None
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            if e.code in (400, 403):                     # a wrong key or a bad alert will not get better by trying again
                raise RuntimeError("The bridge refused the alert: %s %s" % (e.code, e.read().decode("utf-8", "replace")))
            last = e
        except Exception as e:                           # the link is down for a moment: wait and try again
            last = e
        time.sleep(2 * (attempt + 1))
    raise RuntimeError("The alert could not be delivered: %r" % (last,))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="Send a Payra anti-theft alert")
    p.add_argument("photos", nargs="*", help="JPEG or PNG files")
    p.add_argument("--server", required=True, help="the bridge, e.g. http://192.168.1.20:8080")
    p.add_argument("--key", required=True, help="the drone key from drone_key.txt")
    p.add_argument("--lat", type=float)
    p.add_argument("--lon", type=float)
    p.add_argument("--tension", type=float, help="rope tension in kg when it was cut")
    p.add_argument("--note", default="")
    a = p.parse_args()
    try:
        print(send_alert(a.server, a.key, a.photos, a.lat, a.lon, a.tension, a.note))
    except Exception as e:
        print(e, file=sys.stderr)
        sys.exit(1)
