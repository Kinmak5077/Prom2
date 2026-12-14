// Smart Trail Radar - Client-Side Offline-First Routing & Risk Engine
let graphData = null;
let adjList = {};
let currentWeather = null;
let map = null;
let baseLayerGroup = null;
let routeLayerGroup = null;
let gpsMarker = null;
let gpsWatchId = null;

const SIMULATED_WEATHER = {
  extreme_heat: {
    temperature_c: 34,
    humidity_pct: 88,
    uv_index: 11,
    active_warnings: [{ code: "WHOT", name: "Very Hot Weather Warning" }]
  },
  rainstorm: {
    temperature_c: 25,
    humidity_pct: 95,
    uv_index: 2,
    active_warnings: [
      { code: "WRAIN", name: "Amber Rainstorm Warning" },
      { code: "WTS", name: "Thunderstorm Warning" }
    ]
  }
};

// 1. Register Service Worker for Offline-First PWA Support
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((err) => {
      console.warn("Service Worker registration failed:", err);
    });
  });
}

// 2. Network Status Monitoring
function updateNetworkBadge() {
  const badge = document.getElementById("networkBadge");
  if (navigator.onLine) {
    badge.textContent = "Online (Sync Ready)";
    badge.className = "badge online";
  } else {
    badge.textContent = "Offline Mode (Cached)";
    badge.className = "badge offline";
  }
}
window.addEventListener("online", updateNetworkBadge);
window.addEventListener("offline", updateNetworkBadge);

// 3. Spatial Utility: Haversine Distance (meters)
function haversineMeters(lon1, lat1, lon2, lat2) {
  const R = 6371000.0;
  const toRad = (deg) => (deg * Math.PI) / 180.0;
  const dPhi = toRad(lat2 - lat1);
  const dLambda = toRad(lon2 - lon1);
  const a =
    Math.sin(dPhi / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLambda / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// 4. Core Algorithm: Ergonomic METs, Tobler Speed, Weather Risk & Weighted A*
function computeEdgeMetrics(edge, profile, weather) {
  const grade = Math.max(0.0, edge.elevation_gain_m / Math.max(edge.length_m, 1.0));
  const fitnessMult = { beginner: 0.8, intermediate: 1.0, advanced: 1.15 }[profile.fitness];
  const ageFactor =
    profile.age <= 45 ? 1.0 : Math.max(0.75, 1.0 - (profile.age - 45) * 0.008);

  const toblerKmh = 6.0 * Math.exp(-3.5 * Math.abs(grade + 0.05)) * fitnessMult * ageFactor;
  const speedMPerMin = Math.max(20.0, (toblerKmh * 1000.0) / 60.0);
  const durationMin = edge.length_m / speedMPerMin;

  // ACSM Walking Metabolic Equation
  const vo2 = 3.5 + 0.1 * speedMPerMin + 1.8 * speedMPerMin * grade;
  const mets = vo2 / 3.5;

  // Dynamic Weather Risk Score (0.0 to 1.0)
  const temp = weather.temperature_c ?? 24;
  const hum = weather.humidity_pct ?? 75;
  const uv = weather.uv_index ?? 3;
  const warnings = weather.active_warnings || [];
  const warningCodes = warnings.map((w) => w.code);

  let heatRisk = Math.max(0.0, (temp - 26.0) / 10.0) * (0.5 + 0.5 * (hum / 100.0));
  const uvRisk = Math.min(0.3, (uv / 11.0) * 0.3);
  let slipRisk = 0.0;

  if (warningCodes.some((c) => ["WRAIN", "WTS", "WL"].includes(c))) {
    slipRisk = Math.min(0.5, (edge.avg_slope_pct / 20.0) * 0.5);
  }
  if (warningCodes.includes("WHOT")) {
    heatRisk += 0.35;
  }

  const riskScore = Math.min(1.0, heatRisk + uvRisk + slipRisk);
  const safeMets = { beginner: 5.5, intermediate: 7.5, advanced: 9.5 }[profile.fitness];
  const metsPenalty = Math.max(0.0, (mets - safeMets) * 0.4);

  const baseKm = edge.length_m / 1000.0;
  const cost =
    baseKm *
    (profile.wDist +
      profile.wMets * (mets / 6.0 + metsPenalty) +
      profile.wRisk * (1.0 + riskScore * 3.0));

  return { cost, durationMin, mets, riskScore };
}

function runWeightedAStar(startId, goalId, profile, weather) {
  const t0 = performance.now();
  const nodes = graphData.nodes;
  const openSet = [{ id: startId, f: 0 }];
  const cameFrom = {};
  const gScore = {};
  Object.keys(nodes).forEach((nid) => (gScore[nid] = Infinity));
  gScore[startId] = 0;

  const goalNode = nodes[goalId];

  while (openSet.length > 0) {
    openSet.sort((a, b) => a.f - b.f);
    const current = openSet.shift().id;

    if (current === goalId) {
      const pathEdges = [];
      let curr = goalId;
      while (cameFrom[curr]) {
        pathEdges.push(cameFrom[curr]);
        curr = cameFrom[curr].prev;
      }
      pathEdges.reverse();
      return {
        pathEdges,
        totalCost: gScore[goalId],
        latencyMs: performance.now() - t0
      };
    }

    const neighbors = adjList[current] || [];
    for (const edge of neighbors) {
      const nxt = edge.to;
      const metrics = computeEdgeMetrics(edge, profile, weather);
      const tentativeG = gScore[current] + metrics.cost;

      if (tentativeG < gScore[nxt]) {
        cameFrom[nxt] = { prev: current, edge, metrics };
        gScore[nxt] = tentativeG;
        const h =
          (haversineMeters(nodes[nxt].lon, nodes[nxt].lat, goalNode.lon, goalNode.lat) /
            1000.0) *
          profile.wDist;
        openSet.push({ id: nxt, f: tentativeG + h });
      }
    }
  }
  return { pathEdges: null, totalCost: Infinity, latencyMs: performance.now() - t0 };
}

// 5. Find Reachable Destinations via BFS
function getReachableNodes(startId) {
  const visited = new Set([startId]);
  const queue = [startId];
  while (queue.length > 0) {
    const curr = queue.shift();
    for (const edge of adjList[curr] || []) {
      if (!visited.has(edge.to)) {
        visited.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  visited.delete(startId);
  return Array.from(visited);
}

// 6. HKO Weather Live Sync + IndexedDB Fallback
function getActiveWeather() {
  const mode = document.getElementById("weatherMode").value;
  if (mode === "extreme_heat") return SIMULATED_WEATHER.extreme_heat;
  if (mode === "rainstorm") return SIMULATED_WEATHER.rainstorm;
  return currentWeather || graphData.default_weather;
}

function renderWeatherUI() {
  const w = getActiveWeather();
  document.getElementById("wTemp").textContent = `${w.temperature_c ?? "--"}°C`;
  document.getElementById("wHum").textContent = `${w.humidity_pct ?? "--"}%`;
  document.getElementById("wUv").textContent = `${w.uv_index ?? "0"}`;

  const banner = document.getElementById("alertBanner");
  const warnings = w.active_warnings || [];
  if (warnings.length > 0 || (w.temperature_c && w.temperature_c >= 32)) {
    const names = warnings.map((item) => item.name).join(" | ") || "High Heat Stress Risk";
    banner.textContent = `PROACTIVE SAFETY ALERT: ${names}. Ergonomic & safety routing weights elevated.`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

async function syncHKOWeather() {
  if (!navigator.onLine) {
    renderWeatherUI();
    return;
  }
  try {
    const [wRes, warnRes] = await Promise.all([
      fetch("https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=en"),
      fetch("https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=en")
    ]);
    const wJson = await wRes.json();
    const warnJson = await warnRes.json();
    if (wJson.offline) return;

    const skTempObj = (wJson.temperature?.data || []).find((d) => d.place === "Sai Kung");
    const temp = skTempObj ? skTempObj.value : currentWeather?.temperature_c ?? 24;
    const hum = wJson.humidity?.data?.[0]?.value ?? 75;
    const uv = wJson.uvindex?.data?.[0]?.value ?? 0;
    const warnings =
      warnJson && !warnJson.offline
        ? Object.entries(warnJson).map(([code, info]) => ({ code, name: info.name }))
        : [];

    currentWeather = {
      timestamp: new Date().toISOString(),
      location: "Sai Kung",
      temperature_c: temp,
      humidity_pct: hum,
      uv_index: uv,
      active_warnings: warnings
    };
    await window.TrailDB.saveWeather(currentWeather);
    renderWeatherUI();
  } catch (err) {
    console.warn("Using cached weather due to network error:", err);
    renderWeatherUI();
  }
}

// 7. Leaflet Map Initialization & Route Rendering
function initMap() {
  map = L.map("map").setView([22.405, 114.335], 12);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 17,
    attribution: "&copy; OpenStreetMap contributors | CSDI & HKO Open Data"
  }).addTo(map);

  baseLayerGroup = L.layerGroup().addTo(map);
  routeLayerGroup = L.layerGroup().addTo(map);

  // Draw all Sai Kung trail segments in subtle slate
  const drawnTrails = new Set();
  for (const edge of graphData.edges) {
    if (drawnTrails.has(edge.trail_id)) continue;
    drawnTrails.add(edge.trail_id);
    const latLngs = edge.coordinates_3d.map((pt) => [pt[1], pt[0]]);
    L.polyline(latLngs, { color: "#64748b", weight: 3, opacity: 0.65 })
      .bindPopup(`<strong>${edge.name_en}</strong><br/>Difficulty: ${edge.difficulty_en}<br/>Slope: ${edge.avg_slope_pct}%`)
      .addTo(baseLayerGroup);
  }

  // Draw trailhead junction markers
  Object.values(graphData.nodes).forEach((node) => {
    L.circleMarker([node.lat, node.lon], {
      radius: 4,
      color: "#0f172a",
      fillColor: "#38bdf8",
      fillOpacity: 0.9,
      weight: 1
    })
      .bindPopup(`<strong>${node.name}</strong> (${node.id})<br/>Elev: ${node.elev}m`)
      .addTo(baseLayerGroup);
  });
}

// 8. UI Helpers & Event Handlers
function getNormalizedProfile() {
  const rawD = parseFloat(document.getElementById("wDist").value);
  const rawM = parseFloat(document.getElementById("wMets").value);
  const rawR = parseFloat(document.getElementById("wRisk").value);
  const sum = rawD + rawM + rawR;

  const wDist = rawD / sum;
  const wMets = rawM / sum;
  const wRisk = rawR / sum;

  document.getElementById("wDistVal").textContent = wDist.toFixed(2);
  document.getElementById("wMetsVal").textContent = wMets.toFixed(2);
  document.getElementById("wRiskVal").textContent = wRisk.toFixed(2);

  return {
    age: parseInt(document.getElementById("userAge").value, 10) || 30,
    weightKg: parseFloat(document.getElementById("userWeight").value) || 65,
    fitness: document.getElementById("userFitness").value,
    wDist,
    wMets,
    wRisk
  };
}

function populateGoalDropdown(startId) {
  const goalSelect = document.getElementById("goalNode");
  const reachable = getReachableNodes(startId);
  goalSelect.innerHTML = "";
  reachable.forEach((nid) => {
    const opt = document.createElement("option");
    opt.value = nid;
    opt.textContent = `${graphData.nodes[nid].name} (${nid})`;
    goalSelect.appendChild(opt);
  });
}

async function handleRouteCalculation() {
  const startId = document.getElementById("startNode").value;
  const goalId = document.getElementById("goalNode").value;
  if (!startId || !goalId) return;

  const profile = getNormalizedProfile();
  await window.TrailDB.saveProfile(profile);

  const weather = getActiveWeather();
  const { pathEdges, latencyMs } = runWeightedAStar(startId, goalId, profile, weather);

  routeLayerGroup.clearLayers();
  const resultCard = document.getElementById("resultCard");
  if (!pathEdges || pathEdges.length === 0) {
    resultCard.classList.add("hidden");
    alert("No connected route found between selected nodes.");
    return;
  }

  let totalDistM = 0;
  let totalTimeMin = 0;
  let metsSum = 0;
  let riskSum = 0;
  const allLatLngs = [];
  const segList = document.getElementById("segmentList");
  segList.innerHTML = "";

  pathEdges.forEach(({ edge, metrics }) => {
    totalDistM += edge.length_m;
    totalTimeMin += metrics.durationMin;
    metsSum += metrics.mets;
    riskSum += metrics.riskScore;

    const latLngs = edge.coordinates_3d.map((pt) => [pt[1], pt[0]]);
    allLatLngs.push(...latLngs);

    const routeColor =
      metrics.riskScore >= 0.6 ? "#ef4444" : metrics.riskScore >= 0.3 ? "#f59e0b" : "#10b981";

    L.polyline(latLngs, { color: routeColor, weight: 6, opacity: 0.95 })
      .bindPopup(
        `<strong>${edge.name_en}</strong><br/>Dist: ${(edge.length_m / 1000).toFixed(2)} km<br/>METs: ${metrics.mets.toFixed(1)} | Risk: ${(metrics.riskScore * 100).toFixed(0)}%`
      )
      .addTo(routeLayerGroup);

    const li = document.createElement("li");
    li.textContent = `${edge.name_en} (${(edge.length_m / 1000).toFixed(2)} km, +${edge.elevation_gain_m}m, METs ${metrics.mets.toFixed(1)})`;
    segList.appendChild(li);
  });

  if (allLatLngs.length > 0) {
    map.fitBounds(L.latLngBounds(allLatLngs), { padding: [30, 30] });
  }

  const avgMets = metsSum / pathEdges.length;
  const avgRisk = riskSum / pathEdges.length;
  const estKcal = (avgMets * 3.5 * profile.weightKg) / 200.0 * totalTimeMin;

  document.getElementById("resDist").textContent = `${(totalDistM / 1000).toFixed(2)} km`;
  document.getElementById("resTime").textContent = `${Math.round(totalTimeMin)} min`;
  document.getElementById("resMets").textContent = avgMets.toFixed(2);
  document.getElementById("resKcal").textContent = `${Math.round(estKcal)} kcal`;
  document.getElementById("resRisk").textContent = `${(avgRisk * 100).toFixed(0)}%`;
  document.getElementById("resLatency").textContent = `${latencyMs.toFixed(2)} ms`;
  resultCard.classList.remove("hidden");
}

function toggleGPS() {
  const btn = document.getElementById("gpsBtn");
  if (!("geolocation" in navigator)) {
    alert("Geolocation is not supported by this browser.");
    return;
  }

  if (gpsWatchId !== null) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
    btn.textContent = "Track GPS";
    btn.classList.remove("active");
    return;
  }

  btn.textContent = "GPS Active";
  btn.classList.add("active");
  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      if (!gpsMarker) {
        gpsMarker = L.circleMarker([latitude, longitude], {
          radius: 8,
          color: "#ffffff",
          fillColor: "#2563eb",
          fillOpacity: 1,
          weight: 2
        })
          .bindPopup("Your Live GPS Position")
          .addTo(map);
      } else {
        gpsMarker.setLatLng([latitude, longitude]);
      }
      map.panTo([latitude, longitude]);
    },
    (err) => {
      console.warn("GPS Error:", err);
      alert("Unable to retrieve GPS signal. Please enable Location Services.");
    },
    { enableHighAccuracy: true, maximumAge: 5000 }
  );
}

// 9. Bootstrap Application
async function initApp() {
  updateNetworkBadge();

  const res = await fetch("./data/saikung_graph.json");
  graphData = await res.json();

  adjList = {};
  Object.keys(graphData.nodes).forEach((nid) => (adjList[nid] = []));
  graphData.edges.forEach((e) => adjList[e.from].push(e));

  // Restore saved user profile from IndexedDB
  const savedProfile = await window.TrailDB.getProfile();
  if (savedProfile) {
    document.getElementById("userAge").value = savedProfile.age || 30;
    document.getElementById("userWeight").value = savedProfile.weightKg || 65;
    document.getElementById("userFitness").value = savedProfile.fitness || "intermediate";
  }

  // Restore cached weather or fallback to default
  const cachedWeather = await window.TrailDB.getWeather();
  currentWeather = cachedWeather || graphData.default_weather;
  renderWeatherUI();
  syncHKOWeather();

  // Populate Start Node dropdown (only nodes with at least 1 outgoing edge)
  const startSelect = document.getElementById("startNode");
  const validStarts = Object.keys(graphData.nodes).filter(
    (nid) => (adjList[nid] || []).length > 0
  );
  validStarts.forEach((nid) => {
    const opt = document.createElement("option");
    opt.value = nid;
    opt.textContent = `${graphData.nodes[nid].name} (${nid})`;
    startSelect.appendChild(opt);
  });

  if (validStarts.length > 0) {
    populateGoalDropdown(validStarts[0]);
  }

  initMap();
  getNormalizedProfile();

  // Bind Event Listeners
  startSelect.addEventListener("change", (e) => populateGoalDropdown(e.target.value));
  document.getElementById("routeBtn").addEventListener("click", handleRouteCalculation);
  document.getElementById("gpsBtn").addEventListener("click", toggleGPS);
  document.getElementById("syncWeatherBtn").addEventListener("click", syncHKOWeather);
  document.getElementById("weatherMode").addEventListener("change", () => {
    renderWeatherUI();
    if (!document.getElementById("resultCard").classList.contains("hidden")) {
      handleRouteCalculation();
    }
  });
  ["wDist", "wMets", "wRisk"].forEach((id) => {
    document.getElementById(id).addEventListener("input", getNormalizedProfile);
  });
}

initApp();