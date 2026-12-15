// Smart Trail Radar v2 - Offline-First Context-Aware Trail Recommender & Risk Engine
let graphData = null;
let poisData = [];
let adjList = {};
let currentWeather = null;
let activeProfile = null;
let recommendedRoutes = [];
let selectedRecIndex = 0;
let currentViewMode = "recommended"; // "recommended" | "custom"

let map = null;
let baseLayerGroup = null;
let altRouteLayerGroup = null;
let routeLayerGroup = null;
let poiLayerGroup = null;
let gpsMarker = null;
let gpsWatchId = null;

const POI_SEARCH_RADIUS_M = 800;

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

// Inline SVGs for distinct offline POI icons (Zero external asset dependency)
const SVG_ICONS = {
  rest: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10l9-6 9 6"/><path d="M5 10v9"/><path d="M19 10v9"/><path d="M3 19h18"/><path d="M8 15h8"/></svg>`,
  resupply: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>`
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
function getSafeMetsLimit(fitness) {
  return { beginner: 5.5, intermediate: 7.5, advanced: 9.5 }[fitness] || 7.5;
}

function formatFitnessLabel(fitness) {
  return { beginner: "Beginner", intermediate: "Intermediate", advanced: "Advanced" }[fitness] || "Intermediate";
}

function computeEdgeMetrics(edge, profile, weather) {
  const grade = Math.max(0.0, edge.elevation_gain_m / Math.max(edge.length_m, 1.0));
  const fitnessMult = { beginner: 0.8, intermediate: 1.0, advanced: 1.15 }[profile.fitness] || 1.0;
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
  const safeMets = getSafeMetsLimit(profile.fitness);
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

function summarizeRoute(startId, goalId, pathEdges, latencyMs, profile) {
  let totalDistM = 0;
  let totalTimeMin = 0;
  let totalGainM = 0;
  let metsSum = 0;
  let riskSum = 0;
  const trailIds = new Set();

  pathEdges.forEach(({ edge, metrics }) => {
    totalDistM += edge.length_m;
    totalTimeMin += metrics.durationMin;
    totalGainM += edge.elevation_gain_m || 0;
    metsSum += metrics.mets;
    riskSum += metrics.riskScore;
    trailIds.add(edge.trail_id);
  });

  const avgMets = metsSum / pathEdges.length;
  const avgRisk = riskSum / pathEdges.length;
  const estKcal = ((avgMets * 3.5 * profile.weightKg) / 200.0) * totalTimeMin;

  return {
    startId,
    goalId,
    startName: graphData.nodes[startId].name,
    goalName: graphData.nodes[goalId].name,
    pathEdges,
    latencyMs,
    totalDistM,
    totalTimeMin,
    totalGainM,
    avgMets,
    avgRisk,
    estKcal,
    trailIds
  };
}

// 5. Reachability & Context-Aware Auto-Recommendation Engine (Top 1–2 Distinct Routes)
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

function computeTopRecommendations(profile, weather) {
  const targetMin = profile.targetDurationMin || 150;
  const safeMets = getSafeMetsLimit(profile.fitness);
  const validStarts = Object.keys(graphData.nodes).filter(
    (nid) => (adjList[nid] || []).length > 0
  );

  const bestByPair = new Map();

  for (const startId of validStarts) {
    const reachable = getReachableNodes(startId);
    for (const goalId of reachable) {
      const result = runWeightedAStar(startId, goalId, profile, weather);
      if (!result.pathEdges || result.pathEdges.length === 0) continue;

      const summary = summarizeRoute(startId, goalId, result.pathEdges, result.latencyMs, profile);

      // Score route: duration fit + safe METs compliance + low environmental risk
      const timeDiffRatio = Math.abs(summary.totalTimeMin - targetMin) / Math.max(targetMin, 30);
      const metsOverload = Math.max(0, summary.avgMets - safeMets) * 2.5;
      const riskPenalty = summary.avgRisk * 1.6;
      const matchScore = timeDiffRatio * 1.9 + metsOverload + riskPenalty;

      summary.matchScore = matchScore;

      // Deduplicate symmetric pairs (A->B vs B->A), keeping the better-scoring direction
      const pairKey = [startId, goalId].sort().join("::");
      const existing = bestByPair.get(pairKey);
      if (!existing || summary.matchScore < existing.matchScore) {
        bestByPair.set(pairKey, summary);
      }
    }
  }

  const ranked = Array.from(bestByPair.values()).sort((a, b) => a.matchScore - b.matchScore);
  if (ranked.length === 0) return [];

  const picked = [ranked[0]];

  // Select a 2nd distinct route with < 50% trail overlap from the 1st recommendation
  for (let i = 1; i < ranked.length; i++) {
    const cand = ranked[i];
    let overlapCount = 0;
    cand.trailIds.forEach((tid) => {
      if (picked[0].trailIds.has(tid)) overlapCount++;
    });
    const overlapRatio = overlapCount / Math.min(cand.trailIds.size, picked[0].trailIds.size);
    if (overlapRatio < 0.5) {
      picked.push(cand);
      break;
    }
  }

  // Fallback if all routes share segments
  if (picked.length < 2 && ranked.length >= 2) {
    picked.push(ranked[1]);
  }

  return picked;
}

// 6. Offline Nearby Rest & Resupply POI Matching
function findNearbyPOIs(pathEdges, maxRadiusM = POI_SEARCH_RADIUS_M) {
  if (!poisData || poisData.length === 0) return { nearby: [], nearestFallback: null };

  const routePoints = [];
  pathEdges.forEach(({ edge }) => {
    const coords = edge.coordinates_3d || [];
    for (let i = 0; i < coords.length; i++) {
      routePoints.push([coords[i][0], coords[i][1]]);
    }
  });

  if (routePoints.length === 0) return { nearby: [], nearestFallback: null };

  const scored = poisData.map((poi) => {
    let minDist = Infinity;
    for (let i = 0; i < routePoints.length; i++) {
      const d = haversineMeters(poi.lon, poi.lat, routePoints[i][0], routePoints[i][1]);
      if (d < minDist) minDist = d;
    }
    return { ...poi, distanceM: Math.round(minDist) };
  });

  scored.sort((a, b) => a.distanceM - b.distanceM);

  const nearby = scored.filter((p) => p.distanceM <= maxRadiusM);
  const nearestFallback = nearby.length === 0 && scored.length > 0 ? scored[0] : null;
  return { nearby, nearestFallback };
}

function createPOIIcon(type) {
  const svg = type === "resupply" ? SVG_ICONS.resupply : SVG_ICONS.rest;
  return L.divIcon({
    className: "custom-poi-marker",
    html: `<div class="poi-pin ${type}" title="${type === "resupply" ? "Resupply Point" : "Rest Area"}">${svg}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
    popupAnchor: [0, -14]
  });
}

function renderNearbyPOIs(pathEdges) {
  poiLayerGroup.clearLayers();
  const { nearby, nearestFallback } = findNearbyPOIs(pathEdges);

  const restCount = nearby.filter((p) => p.type === "rest").length;
  const resupplyCount = nearby.filter((p) => p.type === "resupply").length;

  document.getElementById("restCount").textContent = String(restCount);
  document.getElementById("resupplyCount").textContent = String(resupplyCount);

  const poiListEl = document.getElementById("poiList");
  poiListEl.innerHTML = "";

  if (nearby.length === 0) {
    const li = document.createElement("li");
    li.className = "empty-hint";
    li.textContent = nearestFallback
      ? `No facilities within ${POI_SEARCH_RADIUS_M}m. Nearest: ${nearestFallback.name} (~${(
          nearestFallback.distanceM / 1000
        ).toFixed(1)} km away). Carry extra water.`
      : "No mapped facilities nearby. Carry sufficient water and sun protection.";
    poiListEl.appendChild(li);
    return;
  }

  nearby.forEach((poi) => {
    const typeLabel = poi.type === "resupply" ? "Resupply Point" : "Rest Area";
    const marker = L.marker([poi.lat, poi.lon], { icon: createPOIIcon(poi.type) })
      .bindPopup(
        `<strong>${poi.name}</strong><br/><em>${typeLabel}</em> (~${poi.distanceM}m from trail)<br/>${poi.details}`
      )
      .addTo(poiLayerGroup);

    const li = document.createElement("li");
    li.className = "poi-item";
    li.innerHTML = `
      <span class="poi-badge ${poi.type}" aria-hidden="true">${
        poi.type === "resupply" ? SVG_ICONS.resupply : SVG_ICONS.rest
      }</span>
      <div class="poi-info">
        <strong>${poi.name}</strong>
        <span>${typeLabel} · ~${poi.distanceM}m · ${poi.details}</span>
      </div>
    `;
    li.addEventListener("click", () => {
      map.panTo([poi.lat, poi.lon], { animate: true });
      marker.openPopup();
    });
    poiListEl.appendChild(li);
  });
}

// 7. HKO Weather Live Sync + IndexedDB Fallback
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
  const btn = document.getElementById("syncWeatherBtn");
  if (!navigator.onLine) {
    if (btn) btn.textContent = "Cached";
    renderWeatherUI();
    return;
  }
  if (btn) btn.textContent = "Syncing...";
  try {
    const [wRes, warnRes] = await Promise.all([
      fetch("https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=en"),
      fetch("https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=en")
    ]);
    const wJson = await wRes.json();
    const warnJson = await warnRes.json();
    if (wJson.offline) {
      if (btn) btn.textContent = "Cached";
      return;
    }

    const skTempObj = (wJson.temperature?.data || []).find((d) => d.place === "Sai Kung");
    const temp = skTempObj ? skTempObj.value : currentWeather?.temperature_c ?? 24;
    const hum = wJson.humidity?.data?.[0]?.value ?? 75;
    const uv = wJson.uvindex?.data?.[0]?.value ?? 0;
    const warnings =
      warnJson && !warnJson.offline && typeof warnJson === "object"
        ? Object.entries(warnJson).map(([code, info]) => ({ code, name: info?.name || code }))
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
    if (activeProfile) refreshCurrentView();

    if (btn) {
      btn.textContent = "Synced ✓";
      setTimeout(() => (btn.textContent = "Sync HKO"), 2000);
    }
  } catch (err) {
    console.warn("Using cached weather due to network error:", err);
    renderWeatherUI();
    if (btn) {
      btn.textContent = "Cached";
      setTimeout(() => (btn.textContent = "Sync HKO"), 2000);
    }
  }
}

// 8. Leaflet Map Initialization & Route Visualization
function initMap() {
  map = L.map("map").setView([22.415, 114.332], 12);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 17,
    attribution: "&copy; OpenStreetMap contributors | CSDI & HKO Open Data"
  }).addTo(map);

  baseLayerGroup = L.layerGroup().addTo(map);
  altRouteLayerGroup = L.layerGroup().addTo(map);
  routeLayerGroup = L.layerGroup().addTo(map);
  poiLayerGroup = L.layerGroup().addTo(map);

  // Draw all Sai Kung trail segments in subtle slate
  const drawnTrails = new Set();
  for (const edge of graphData.edges) {
    if (drawnTrails.has(edge.trail_id)) continue;
    drawnTrails.add(edge.trail_id);
    const latLngs = edge.coordinates_3d.map((pt) => [pt[1], pt[0]]);
    L.polyline(latLngs, { color: "#64748b", weight: 3, opacity: 0.55 })
      .bindPopup(
        `<strong>${edge.name_en}</strong><br/>Difficulty: ${edge.difficulty_en}<br/>Slope: ${edge.avg_slope_pct}%`
      )
      .addTo(baseLayerGroup);
  }

  // Draw trailhead junction markers
  Object.values(graphData.nodes).forEach((node) => {
    L.circleMarker([node.lat, node.lon], {
      radius: 4,
      color: "#0f172a",
      fillColor: "#38bdf8",
      fillOpacity: 0.85,
      weight: 1
    })
      .bindPopup(`<strong>${node.name}</strong> (${node.id})<br/>Elev: ${node.elev}m`)
      .addTo(baseLayerGroup);
  });
}

function getRiskColor(riskScore) {
  return riskScore >= 0.6 ? "#ef4444" : riskScore >= 0.3 ? "#f59e0b" : "#10b981";
}

function getRiskLevelClass(riskScore) {
  return riskScore >= 0.6 ? "high" : riskScore >= 0.3 ? "medium" : "low";
}

function displayRouteOnMapAndPanel(routeSummary, titleLabel, otherRecRoutes = []) {
  routeLayerGroup.clearLayers();
  altRouteLayerGroup.clearLayers();

  // Draw alternative recommended route(s) as dashed preview lines
  otherRecRoutes.forEach(({ route, index }) => {
    route.pathEdges.forEach(({ edge }) => {
      const latLngs = edge.coordinates_3d.map((pt) => [pt[1], pt[0]]);
      L.polyline(latLngs, {
        color: "#38bdf8",
        weight: 4,
        opacity: 0.7,
        dashArray: "7, 7"
      })
        .bindTooltip(`Option ${index + 1}: ${route.startName} → ${route.goalName} (Click to select)`)
        .on("click", () => selectRecommendedRoute(index))
        .addTo(altRouteLayerGroup);
    });
  });

  // Draw selected primary route with color-coded risk segments
  const allLatLngs = [];
  const segList = document.getElementById("segmentList");
  segList.innerHTML = "";

  routeSummary.pathEdges.forEach(({ edge, metrics }) => {
    const latLngs = edge.coordinates_3d.map((pt) => [pt[1], pt[0]]);
    allLatLngs.push(...latLngs);

    const routeColor = getRiskColor(metrics.riskScore);
    L.polyline(latLngs, { color: routeColor, weight: 6, opacity: 0.96 })
      .bindPopup(
        `<strong>${edge.name_en}</strong><br/>Dist: ${(edge.length_m / 1000).toFixed(2)} km<br/>METs: ${metrics.mets.toFixed(1)} | Risk: ${(metrics.riskScore * 100).toFixed(0)}%`
      )
      .addTo(routeLayerGroup);

    const li = document.createElement("li");
    li.textContent = `${edge.name_en} (${(edge.length_m / 1000).toFixed(2)} km, +${edge.elevation_gain_m}m, METs ${metrics.mets.toFixed(1)})`;
    segList.appendChild(li);
  });

  // Render nearby Rest & Resupply POIs for the selected route
  renderNearbyPOIs(routeSummary.pathEdges);

  if (allLatLngs.length > 0) {
    map.fitBounds(L.latLngBounds(allLatLngs), { padding: [36, 36] });
  }

  // Update Detailed Analysis Card
  document.getElementById("resultCardTitle").textContent = titleLabel;
  document.getElementById("resDist").textContent = `${(routeSummary.totalDistM / 1000).toFixed(2)} km`;
  document.getElementById("resTime").textContent = `${Math.round(routeSummary.totalTimeMin)} min`;
  document.getElementById("resMets").textContent = routeSummary.avgMets.toFixed(2);
  document.getElementById("resKcal").textContent = `${Math.round(routeSummary.estKcal)} kcal`;
  document.getElementById("resRisk").textContent = `${(routeSummary.avgRisk * 100).toFixed(0)}%`;
  document.getElementById("resLatency").textContent = `${routeSummary.latencyMs.toFixed(2)} ms`;
  document.getElementById("resultCard").classList.remove("hidden");
}

function renderRecommendedCards() {
  const container = document.getElementById("recommendedList");
  container.innerHTML = "";

  if (!recommendedRoutes || recommendedRoutes.length === 0) {
    container.innerHTML = `<p class="empty-hint">No matching trails found for the current parameters.</p>`;
    return;
  }

  recommendedRoutes.forEach((route, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `rec-card${currentViewMode === "recommended" && idx === selectedRecIndex ? " active" : ""}`;

    const rankText = idx === 0 ? "Option 1 · Best Match" : "Option 2 · Alternative";
    const riskPct = Math.round(route.avgRisk * 100);
    const riskCls = getRiskLevelClass(route.avgRisk);

    btn.innerHTML = `
      <div class="rec-top">
        <span class="rec-rank">${rankText}</span>
        <span class="rec-risk-pill ${riskCls}">Risk ${riskPct}%</span>
      </div>
      <div class="rec-title">${route.startName} → ${route.goalName}</div>
      <div class="rec-meta">
        <span>${(route.totalDistM / 1000).toFixed(2)} km</span>
        <span>· ${Math.round(route.totalTimeMin)} min</span>
        <span>· METs ${route.avgMets.toFixed(1)}</span>
        <span>· +${Math.round(route.totalGainM)}m</span>
      </div>
    `;

    btn.addEventListener("click", () => selectRecommendedRoute(idx));
    container.appendChild(btn);
  });
}

function selectRecommendedRoute(index) {
  if (!recommendedRoutes[index]) return;
  currentViewMode = "recommended";
  selectedRecIndex = index;
  renderRecommendedCards();

  const chosen = recommendedRoutes[index];
  const others = recommendedRoutes
    .map((route, i) => ({ route, index: i }))
    .filter((item) => item.index !== index);

  displayRouteOnMapAndPanel(
    chosen,
    `Option ${index + 1}: ${chosen.startName} → ${chosen.goalName}`,
    others
  );
}

function generateRecommendations() {
  if (!activeProfile) return;
  const weather = getActiveWeather();
  recommendedRoutes = computeTopRecommendations(activeProfile, weather);
  selectedRecIndex = 0;
  currentViewMode = "recommended";
  renderRecommendedCards();
  if (recommendedRoutes.length > 0) {
    selectRecommendedRoute(0);
  }
}

function refreshCurrentView() {
  if (currentViewMode === "custom") {
    handleCustomRouteCalculation(false);
  } else {
    generateRecommendations();
  }
}

// 9. Profile Sync, Onboarding & Returning Session Modal
function syncProfileToUI(profile) {
  document.getElementById("userAge").value = profile.age;
  document.getElementById("userWeight").value = profile.weightKg;
  document.getElementById("userFitness").value = profile.fitness;

  document.getElementById("modalAge").value = profile.age;
  document.getElementById("modalWeight").value = profile.weightKg;
  document.getElementById("modalFitness").value = profile.fitness;
  document.getElementById("modalDuration").value = profile.targetDurationMin || 150;

  const fitLabel = formatFitnessLabel(profile.fitness);
  document.getElementById("activeProfileSummary").textContent =
    `Age ${profile.age} · ${profile.weightKg} kg · ${fitLabel} · Target ${profile.targetDurationMin || 150} min`;

  highlightDurationChip(profile.targetDurationMin || 150);
}

function highlightDurationChip(mins) {
  document.querySelectorAll(".chip-btn").forEach((chip) => {
    chip.classList.toggle("active", parseInt(chip.dataset.mins, 10) === parseInt(mins, 10));
  });
}

function openOnboardingModal(mode) {
  const modal = document.getElementById("onboardingModal");
  const title = document.getElementById("modalTitle");
  const subtitle = document.getElementById("modalSubtitle");
  const savedBox = document.getElementById("savedProfileBox");
  const savedText = document.getElementById("savedProfileText");
  const fieldsGroup = document.getElementById("profileFieldsGroup");
  const durationLabel = document.getElementById("modalDurationLabel");
  const submitBtn = document.getElementById("modalSubmitBtn");

  if (mode === "returning" && activeProfile) {
    title.textContent = "Welcome Back to Smart Trail Radar";
    subtitle.textContent = "Your hiker profile is loaded from local storage. Set today's target hiking duration.";
    savedText.textContent = `Age ${activeProfile.age} · ${activeProfile.weightKg} kg · ${formatFitnessLabel(activeProfile.fitness)}`;
    savedBox.classList.remove("hidden");
    fieldsGroup.classList.add("hidden");
    durationLabel.textContent = "How long would you like to hike today? (minutes)";
    submitBtn.textContent = "Start & View Recommended Trails";
  } else if (mode === "edit" && activeProfile) {
    title.textContent = "Update Your Hiker Profile";
    subtitle.textContent = "Changes are saved locally in IndexedDB and immediately update route recommendations.";
    savedBox.classList.add("hidden");
    fieldsGroup.classList.remove("hidden");
    durationLabel.textContent = "Expected Hiking Duration (minutes)";
    submitBtn.textContent = "Save Changes & Refresh Trails";
  } else {
    title.textContent = "Welcome to Smart Trail Radar";
    subtitle.textContent = "Enter your profile once to receive personalized, safe Sai Kung trail recommendations.";
    savedBox.classList.add("hidden");
    fieldsGroup.classList.remove("hidden");
    durationLabel.textContent = "Expected Hiking Duration (minutes)";
    submitBtn.textContent = "Save & View Recommended Trails";
  }

  highlightDurationChip(document.getElementById("modalDuration").value);
  modal.classList.remove("hidden");
}

async function handleModalSubmit(e) {
  e.preventDefault();
  const profile = {
    age: parseInt(document.getElementById("modalAge").value, 10) || 30,
    weightKg: parseFloat(document.getElementById("modalWeight").value) || 65,
    fitness: document.getElementById("modalFitness").value || "intermediate",
    targetDurationMin: parseInt(document.getElementById("modalDuration").value, 10) || 150,
    wDist: 0.35,
    wMets: 0.35,
    wRisk: 0.30
  };

  activeProfile = profile;
  await window.TrailDB.saveProfile(profile);
  syncProfileToUI(profile);
  document.getElementById("onboardingModal").classList.add("hidden");
  generateRecommendations();
}

// 10. Manual Custom Route Planner (Collapsible Accordion)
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

async function handleCustomRouteCalculation(saveChanges = true) {
  const startId = document.getElementById("startNode").value;
  const goalId = document.getElementById("goalNode").value;
  if (!startId || !goalId) return;

  const profile = {
    age: parseInt(document.getElementById("userAge").value, 10) || 30,
    weightKg: parseFloat(document.getElementById("userWeight").value) || 65,
    fitness: document.getElementById("userFitness").value || "intermediate",
    targetDurationMin: activeProfile?.targetDurationMin || 150,
    wDist: 0.35,
    wMets: 0.35,
    wRisk: 0.30
  };

  activeProfile = profile;
  if (saveChanges) {
    await window.TrailDB.saveProfile(profile);
    syncProfileToUI(profile);
  }

  const weather = getActiveWeather();
  const { pathEdges, latencyMs } = runWeightedAStar(startId, goalId, profile, weather);

  if (!pathEdges || pathEdges.length === 0) {
    alert("No connected route found between selected nodes.");
    return;
  }

  currentViewMode = "custom";
  renderRecommendedCards();

  const summary = summarizeRoute(startId, goalId, pathEdges, latencyMs, profile);
  displayRouteOnMapAndPanel(
    summary,
    `Custom Route: ${summary.startName} → ${summary.goalName}`,
    []
  );
}

// 11. Offline-Capable Live GPS Tracking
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

// 12. Bootstrap Application
async function initApp() {
  updateNetworkBadge();

  const [graphRes, poisRes] = await Promise.all([
    fetch("./data/saikung_graph.json"),
    fetch("./data/saikung_pois.json").catch(() => null)
  ]);

  graphData = await graphRes.json();
  if (poisRes && poisRes.ok) {
    poisData = await poisRes.json();
  }

  adjList = {};
  Object.keys(graphData.nodes).forEach((nid) => (adjList[nid] = []));
  graphData.edges.forEach((e) => adjList[e.from].push(e));

  // Populate Start/Goal dropdowns for collapsible custom planner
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

  // Restore cached weather or fallback to default, then attempt live HKO sync
  const cachedWeather = await window.TrailDB.getWeather();
  currentWeather = cachedWeather || graphData.default_weather;
  renderWeatherUI();
  syncHKOWeather();

  // Bind UI & Modal Event Listeners
  document.getElementById("onboardingForm").addEventListener("submit", handleModalSubmit);
  document.getElementById("toggleEditProfileBtn").addEventListener("click", () => {
    document.getElementById("profileFieldsGroup").classList.toggle("hidden");
  });
  document.getElementById("openProfileBtn").addEventListener("click", () => {
    openOnboardingModal("edit");
  });
  document.getElementById("changeDurationBtn").addEventListener("click", () => {
    openOnboardingModal(activeProfile ? "returning" : "first_visit");
  });
  document.querySelectorAll(".chip-btn").forEach((chip) => {
    chip.addEventListener("click", () => {
      const mins = chip.dataset.mins;
      document.getElementById("modalDuration").value = mins;
      highlightDurationChip(mins);
    });
  });
  document.getElementById("modalDuration").addEventListener("input", (e) => {
    highlightDurationChip(e.target.value);
  });
  document.getElementById("onboardingModal").addEventListener("click", (e) => {
    if (e.target.id === "onboardingModal" && activeProfile) {
      e.target.classList.add("hidden");
    }
  });

  startSelect.addEventListener("change", (e) => populateGoalDropdown(e.target.value));
  document.getElementById("routeBtn").addEventListener("click", () => handleCustomRouteCalculation(true));
  document.getElementById("gpsBtn").addEventListener("click", toggleGPS);
  document.getElementById("syncWeatherBtn").addEventListener("click", syncHKOWeather);
  document.getElementById("weatherMode").addEventListener("change", () => {
    renderWeatherUI();
    if (activeProfile) refreshCurrentView();
  });

  // Check IndexedDB for returning vs. first-time user
  const savedProfile = await window.TrailDB.getProfile();
  if (savedProfile && savedProfile.age) {
    activeProfile = {
      age: savedProfile.age,
      weightKg: savedProfile.weightKg || 65,
      fitness: savedProfile.fitness || "intermediate",
      targetDurationMin: savedProfile.targetDurationMin || 150,
      wDist: 0.35,
      wMets: 0.35,
      wRisk: 0.30
    };
    syncProfileToUI(activeProfile);
    generateRecommendations();
    openOnboardingModal("returning");
  } else {
    openOnboardingModal("first_visit");
  }
}

initApp();