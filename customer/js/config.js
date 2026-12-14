/* Payra customer site: settings and catalogue.
   Everything a non-programmer may want to change lives in this file.
   Numbers marked [report] come from the FYDP project report (system-level specifications). */
window.Payra = window.Payra || {};

Payra.config = {
  /* true while the site is a demonstration: shows the test sign-in hint, lets a tester move the sample
     restaurants next to wherever they are, and puts the nearest one on the drone's pad when an
     operations bridge serves the site. Set to false for a real service. */
  testBuild: true,

  /* ---- Drone and flight numbers ---- */
  hoverAltM: 10,          // non-landing hover delivery 10 m above the target (the report had 15 m; the winch reaches 10 m)
  storeyHeightM: 3.2,     // one storey, floor to floor: a roof is storeys x this above the street (the bridge's --floor-height)
  ceilingM: 61,           // [report] flights stay under 200 ft (61 m) above take-off
  tetherLowerRate: 0.5,   // [report] winch lowers at 0.3-0.5 m/s
  tetherRetractRate: 0.5, // [report] winch raises at 0.3-0.5 m/s
  maxPayloadG: 1500,      // [report] 1 to 1.5 kg in the delivery box
  serviceRadiusM: 1000,   // [report] 1 km delivery radius: a restaurant's drones deliver within 1 km of it
  maxRouteM: 2000,        // [report] up to 2 km flown per mission: restaurant -> customer -> restaurant
  cameraFovDeg: 75,       // [report] Pi Camera Module 3 on the underside of the box
  gpsAccuracyM: 2,        // [report] waypoint navigation is good to about 2 m; the marker does the rest
  cruiseAltM: 40,         // placeholder (the report only caps flight at 200 ft / 61 m above ground)
  cruiseSpeed: 12,        // placeholder, m/s over the ground
  climbRate: 2.5,         // placeholder, m/s
  descentRate: 2.0,       // placeholder, m/s

  /* ---- Landing marker: OpenCV DICT_7X7_1000, printed with a 20 x 20 inch black square ---- */
  marker: { sideMm: 508, borderMm: 50.8 },

  /* ---- Ground handling times, in seconds ---- */
  confirmSeconds: 6,      // restaurant accepts, one of its drones is assigned
  loadSeconds: 40,        // drone on the restaurant's pad while staff pack and attach the food
  waitSeconds: 300,       // food loaded: the customer has this long to press "I'm at my marker", or the drone stays
  scanSeconds: 8,         // hovering, looking for the customer's marker
  releaseSeconds: 8,      // box on the ground, open

  /* ---- Money (Bangladeshi taka) ---- */
  fee: { base: 49, perKm: 15 },

  /* ---- There is no depot: every restaurant keeps its own drones on a pad, and each delivery flies
          from the restaurant to the customer and back. "area" is only the point the sample restaurants
          below are placed around, so moving it moves the whole demonstration.
          Default: BRAC University, Merul Badda, Dhaka. ---- */
  area: { name: "Merul Badda", lat: 23.7726, lng: 90.4253 },

  /* ---- Test accounts. A static site cannot keep a password secret: this is a demo gate only.
          The operator server (phase 2) takes over sign-in and marker allocation.
          markerId is the ArUco id (0-999), one per account. "at" is the starting pin, in metres
          north and east of the area's centre; it is a placeholder until the customer sets their real spot. ---- */
  accounts: [
    {
      username: "admin", password: "admin", markerId: 0,
      profile: {
        name: "Admin", phone: "",
        address: { line: "", spot: "rooftop", storeys: "", note: "", at: [-300, -200] }
      }
    }
  ],

  /* Where the box can come down. No balconies: the drone lowers food onto a rooftop or at ground level.
     For a rooftop the customer gives the building's storeys, so the drone holds hoverAltM above the roof. */
  dropSpots: { rooftop: "Rooftop", ground: "Yard or ground level" },

  /* ---- Sample restaurants, each with its own drone pad. at = metres [north, east] of the area's
          centre; the pad is at the restaurant's pin. emoji stands in for a photo.
          grams = packed weight of one portion; the drone's payload limit uses it. ---- */
  restaurants: [
    {
      id: "handi-dum", name: "Handi & Dum", tags: ["Biryani", "Bengali"], hue: 28, emoji: "🍛",
      blurb: "Slow-cooked kacchi and tehari, sealed in the pot.",
      at: [180, 220],
      menu: [
        { id: "kacchi", cat: "Rice", name: "Mutton kacchi biryani", desc: "Basmati, mutton, potato, borhani on the side", price: 380, grams: 520 },
        { id: "tehari", cat: "Rice", name: "Beef tehari", desc: "Mustard oil, green chilli, kalijeera rice", price: 260, grams: 450 },
        { id: "morog", cat: "Rice", name: "Morog polao", desc: "Chicken roast over fragrant polao", price: 300, grams: 480 },
        { id: "jali", cat: "Sides", name: "Jali kabab (2 pcs)", desc: "Egg-laced minced beef patties", price: 140, grams: 160 },
        { id: "borhani", cat: "Drinks", name: "Borhani", desc: "Spiced yoghurt drink, 250 ml", price: 60, grams: 270 },
        { id: "firni", cat: "Sweets", name: "Firni", desc: "Rice pudding in a clay cup", price: 80, grams: 150 }
      ]
    },
    {
      id: "smash-para", name: "Smash Para", tags: ["Burgers", "Fast food"], hue: 8, emoji: "🍔",
      blurb: "Thin smashed patties, soft buns, nothing else in the way.",
      at: [-200, 260],
      menu: [
        { id: "single", cat: "Burgers", name: "Single smash", desc: "Beef patty, cheese, pickles, house sauce", price: 240, grams: 230 },
        { id: "double", cat: "Burgers", name: "Double smash", desc: "Two patties, two cheese", price: 340, grams: 320 },
        { id: "naga", cat: "Burgers", name: "Naga chicken burger", desc: "Fried thigh, naga mayo, slaw", price: 280, grams: 290 },
        { id: "fries", cat: "Sides", name: "Masala fries", desc: "Skin-on, chaat masala", price: 120, grams: 180 },
        { id: "wings", cat: "Sides", name: "Wings (6 pcs)", desc: "Honey-chilli glaze", price: 260, grams: 300 },
        { id: "lemon", cat: "Drinks", name: "Mint lemonade", desc: "Sealed cup, 350 ml", price: 90, grams: 380 }
      ]
    },
    {
      id: "bhorta-bari", name: "Bhorta Bari", tags: ["Bengali", "Home-style"], hue: 150, emoji: "🍚",
      blurb: "Rice, dal and a tray of bhortas, the way lunch is at home.",
      at: [300, -150],
      menu: [
        { id: "thali", cat: "Meals", name: "Bhorta thali", desc: "Rice, dal, five bhortas of the day", price: 220, grams: 560 },
        { id: "ilish", cat: "Meals", name: "Shorshe ilish with rice", desc: "Hilsa in mustard gravy", price: 420, grams: 540 },
        { id: "khichuri", cat: "Meals", name: "Bhuna khichuri with beef", desc: "Roasted moong, slow beef bhuna", price: 280, grams: 500 },
        { id: "begun", cat: "Sides", name: "Begun bhaja", desc: "Fried aubergine, 3 slices", price: 70, grams: 140 },
        { id: "doi", cat: "Sweets", name: "Mishti doi", desc: "Set sweet yoghurt, clay pot", price: 90, grams: 220 }
      ]
    },
    {
      id: "tong-cha", name: "Tong Cha Corner", tags: ["Snacks", "Tea"], hue: 45, emoji: "☕",
      blurb: "Evening adda food: fuchka, chotpoti and proper dudh cha.",
      at: [-120, -260],
      menu: [
        { id: "fuchka", cat: "Snacks", name: "Fuchka (8 pcs)", desc: "Tamarind water packed separately", price: 90, grams: 260 },
        { id: "chotpoti", cat: "Snacks", name: "Chotpoti", desc: "Dried peas, egg, tamarind, chilli", price: 100, grams: 300 },
        { id: "singara", cat: "Snacks", name: "Singara (4 pcs)", desc: "Potato and peanut filling", price: 60, grams: 220 },
        { id: "roll", cat: "Snacks", name: "Chicken kathi roll", desc: "Paratha, egg, grilled chicken", price: 150, grams: 240 },
        { id: "cha", cat: "Drinks", name: "Dudh cha flask (2 cups)", desc: "Sealed insulated cup", price: 70, grams: 330 }
      ]
    },
    {
      id: "noodle-goli", name: "Noodle Goli", tags: ["Asian", "Noodles"], hue: 345, emoji: "🍜",
      blurb: "Wok noodles and dumplings, boxed so nothing spills in the air.",
      at: [-380, 60],
      menu: [
        { id: "chow", cat: "Noodles", name: "Chicken chow mein", desc: "Egg noodles, cabbage, soy", price: 230, grams: 420 },
        { id: "ramen", cat: "Noodles", name: "Dry beef ramen", desc: "Brothless, chilli oil, soft egg", price: 320, grams: 460 },
        { id: "rice", cat: "Rice", name: "Egg fried rice", desc: "Spring onion, white pepper", price: 190, grams: 400 },
        { id: "momo", cat: "Sides", name: "Chicken momo (6 pcs)", desc: "Steamed, tomato achar", price: 180, grams: 240 },
        { id: "wonton", cat: "Sides", name: "Fried wonton (8 pcs)", desc: "Prawn and chicken", price: 200, grams: 200 }
      ]
    },
    {
      id: "mishti-mohol", name: "Mishti Mohol", tags: ["Sweets", "Dessert"], hue: 320, emoji: "🍮",
      blurb: "Fresh chhana sweets, made in the morning and gone by night.",
      at: [60, 330],
      menu: [
        { id: "roshogolla", cat: "Sweets", name: "Roshogolla (6 pcs)", desc: "In light syrup, sealed tub", price: 150, grams: 420 },
        { id: "chomchom", cat: "Sweets", name: "Chomchom (4 pcs)", desc: "Mawa-rolled", price: 160, grams: 300 },
        { id: "sandesh", cat: "Sweets", name: "Nolen gur sandesh (6 pcs)", desc: "Date-palm jaggery", price: 240, grams: 240 },
        { id: "malai", cat: "Sweets", name: "Roshmalai", desc: "Saffron milk, 300 g tub", price: 220, grams: 340 },
        { id: "lassi", cat: "Drinks", name: "Sweet lassi", desc: "Sealed cup, 300 ml", price: 100, grams: 330 }
      ]
    }
  ]
};

/* A point so many metres north and east of another. */
Payra.offset = function (from, north, east) {
  var perDeg = 111195;                                   // metres in one degree of latitude
  return {
    lat: from.lat + north / perDeg,
    lng: from.lng + east / (perDeg * Math.cos(from.lat * Math.PI / 180))
  };
};

/* The tallest building whose roof a drone can serve: it cruises 5 m above its hover height, under the ceiling. */
Payra.maxStoreys = function () {
  var c = Payra.config;
  return Math.floor((c.ceilingM - 5 - c.hoverAltM) / c.storeyHeightM);
};

/* Lay the sample restaurants out around a point. */
Payra.setArea = function (pt) {
  var c = Payra.config;
  c.area.lat = pt.lat; c.area.lng = pt.lng;
  c.restaurants.forEach(function (r) {
    var p = Payra.offset(c.area, r.at[0], r.at[1]);
    r.lat = p.lat; r.lng = p.lng;
  });
};
Payra.setArea(Payra.config.area);

/* Test builds: move the sample layout so that the restaurant nearest a drone's pad sits on it, as if
   that drone belonged to it. Returns that restaurant. */
Payra.restaurantOnPad = function (pad) {
  var c = Payra.config, best = null, bestD = Infinity, cl = Math.cos(pad.lat * Math.PI / 180);
  c.restaurants.forEach(function (r) {
    var d = Math.hypot(r.lat - pad.lat, (r.lng - pad.lng) * cl);
    if (d < bestD) { bestD = d; best = r; }
  });
  if (!best) return null;
  var a = Payra.offset(pad, -best.at[0], -best.at[1]);
  Payra.setArea(a);
  return best;
};
