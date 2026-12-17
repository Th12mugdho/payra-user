# Payra

Payra (পায়রা, "pigeon") is an autonomous food-delivery drone system. There is no central drone hub:
every restaurant keeps its own drones on a pad. A customer orders from a nearby restaurant; staff load
the food into one of its drones, which takes off from the restaurant, flies to the customer, finds the
customer's ArUco marker, holds at 10 m and lowers the delivery box on a tether, then flies back and
lands on the restaurant's pad.

This repository holds:

| Part | Folder | State |
|---|---|---|
| **Customer website** | `customer/` | Built. Static site, runs on GitHub Pages. Tracking is simulated until the server is connected. |
| **Pilot site** | `pilot/` | Built. A ground-control station in the browser: fly the drone, plan missions and surveys (Mission Planner `.waypoints` in and out), video, instruments, and the drone in 3D with its digital twin. Served by the operator's bridge at `http://<laptop>:8080/pilot/`. |
| **Operator console** | `operator/` | Built. A bridge on the operator's laptop links the drone (MAVLink, directly or through Mission Planner), the pilot site, the console page, the customer site and a digital twin, including the team's Gazebo simulation (`operator/gz_twin.py`). See `operator/README.md`. Tested against a simulated drone, also through a real Mission Planner; not yet on the aircraft. |
| **3D model** | `customer/assets/payra/`, `tools/build_drone_model.py` | The Payra drone (Design Approach B) built from the team's Gazebo SDF and STL files, shown in 3D on all three sites (`customer/js/drone3d.js`). |

## Customer website

Open `customer/index.html` in a browser, or serve the folder:

```bash
cd customer
python -m http.server 8000      # then visit http://localhost:8000
```

Sign in with username `admin`, password `admin`.

What a customer can do:

- **Order**: browse six sample restaurants, add dishes from one of them. The cart enforces the drone's
  payload limit (1.5 kg) and one restaurant per flight.
- **Set the drop spot exactly**: "Use my current location" takes the phone's GPS fix and keeps listening
  while it sharpens; the pin can then be dragged on satellite imagery zoomed in to the building, or set by
  pasting coordinates from a maps app. A ring around the pin shows what the drone's camera sees from
  10 m, which is where the marker has to lie. An order cannot be placed to a spot nobody chose.
- **Rooftop or ground, no balconies**: for a rooftop the customer enters how many storeys the building
  has (ground floor included, 1 to 14), and the drone holds 10 m above that roof: storeys × 3.2 m + 10 m
  above the street. Taller roofs would take it above the 61 m (200 ft) ceiling.
- **Range rules**: a restaurant's drones deliver within 1 km of it, so a mission (restaurant, customer,
  restaurant) stays within the 2 km a battery flies. Restaurants farther from the drop spot are shown
  but can't be ordered from, and a drop spot no restaurant reaches is refused.
- **Get the landing marker**: each account has its own ArUco marker (profile page). It downloads as a
  print-shop PDF with a 20 x 20 inch black square, on a 24 inch sheet with a white border or edge to edge.
- **Track the delivery**: live map with the drone, the restaurant and the drop spot; a status headline and
  time to arrival; the drone in 3D (the team's own model) above the customer's marker as the box comes
  down the tether, or a side-view drawing of the same.
- **Pay, then hand-off**: checkout ends in a "Proceed to payment" step (simulated in this build) that
  states the refund rules before the customer pays. Once the food is loaded, the tracking page sounds an
  alert (and a browser notification, if allowed) and the customer has 5 minutes to press "I'm at my
  marker". The drone takes off only then, so it never waits in the air. If nobody presses in time, the
  drone stays on the pad and the order is "not received": the food is refunded, the delivery fee is not.
- **See past orders**, reorder, and cancel an order, with a full refund, until the food is loaded.

The site is built for phones first: nothing scrolls sideways from 320 px up, every control is at least
44 px, the tabs sit in a bar at the bottom, checkout carries its order button along, and on a touch
screen the drop-spot map moves with two fingers so one finger always scrolls the page. It can be added
to a phone's home screen (`manifest.webmanifest`).

### What is real and what is simulated

| | |
|---|---|
| ArUco markers | Real. The patterns are OpenCV's `DICT_7X7_1000` dictionary; account `admin` has id 0, identical to the team's reference file `7x7_1000-0.jpg`. The PDF prints the black square at exactly 508 mm (20 in), and `cv2.aruco` reads the right id from it. |
| Drop-spot position | Real. It comes from the device's GPS, a pin on satellite imagery or typed coordinates, is stored to full precision, and is the point the flight plan ends on. How exact a GPS fix is depends on the device: a phone outdoors is good to a few metres, a laptop often only to tens of metres, and the page says which. |
| Drone position and status | Simulated. `customer/js/sim.js` lays out a flight plan when the order is placed and computes the drone's state from elapsed time. The tracking page has a 1×/5×/20× speed control for demonstrations. |
| Sign-in | A demo gate only. The check runs in the browser and the test password is in the source, so it keeps nobody out. |
| Orders, profile, cart | Stored in the browser (`localStorage`). Nothing is sent anywhere. |
| Payment | Not connected. |

### Files

| File | What it holds |
|---|---|
| `js/config.js` | Everything meant to be edited: flight numbers (hover height, winch speeds, payload, range), marker size, fees, where the sample restaurants are, test accounts and their marker ids, restaurants and menus |
| `js/map.js` | What both maps share: street and satellite layers, the drop pin, the camera-view ring, GPS locating, coordinate parsing |
| `js/sim.js` | The flight model: plan a delivery, and the drone's state at any moment |
| `js/aruco.js` | The marker dictionary and drawing |
| `js/pdf.js` | The printable marker sheet (a hand-written vector PDF, no library) |
| `js/track.js` | The tracking page |
| `js/app.js` | Sign-in, routing and the other pages |
| `js/store.js` | What the browser remembers |
| `js/ui.js`, `css/payra.css` | Shared helpers and the stylesheet (light and dark) |
| `vendor/leaflet-1.9.4/` | The map library (BSD-2-Clause). Map tiles come from OpenStreetMap and need internet. |

Numbers marked `[report]` in `config.js` come from the project report: 0.3-0.5 m/s winch,
1.5 kg payload, 1 km delivery radius, 2 km per mission, 75 degree camera. Cruise height (40 m), cruise
speed (12 m/s) and climb and descent rates are still placeholders. The hover height is 10 m (the report
had 15 m), which is also the winch's longest tether.

The sample restaurants are placed in metres around `area` in `config.js` (BRAC University, Merul
Badda), so changing `area` moves the whole demonstration; each restaurant's drone pad is at its pin.
While `testBuild` is `true`, a tester whose pin no restaurant reaches is also offered a button that moves
the sample restaurants next to them, so the site can be tried from anywhere. When the operator's bridge
serves the site, a test build also moves the layout so that the restaurant nearest the bridge's drone
(Handi & Dum, where the simulators start) sits on the drone's pad.

Location needs a secure address: it works on GitHub Pages (https) and on `localhost`.

### Publish on GitHub Pages

`.github/workflows/pages.yml` publishes the `customer/` folder on every push to `main` that touches it.
Turn it on once: repository **Settings → Pages → Build and deployment → Source: GitHub Actions**.
The site then appears at `https://<user>.github.io/<repository>/`.

### Connected to the operator's bridge

Opened through the bridge (`http://<operator laptop>:8080/customer/`) instead of GitHub Pages, the same
site sends each order to the bridge, which flies it by itself while the operator watches, and follows the real drone: `customer/js/live.js` builds the
tracking page's state from the order's stage at the operator's desk and the drone's telemetry, in place
of the simulation. Sign-in, profiles and marker ids are still kept in the browser; a real service needs
them on a server.
