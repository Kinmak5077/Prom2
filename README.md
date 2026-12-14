# Prom2
# Smart Trail Radar: Offline-First Personalized Trail Recommendation & Risk Prediction System

**MSc Data Science Dissertation (PROM02) – University of Sunderland**  
**Case Study:** Sai Kung District, Hong Kong

## Overview
An offline-first Progressive Web Application (PWA) integrating 2D spatial trail networks and elevation metadata (CSDI), real-time weather data (Hong Kong Observatory), and ergonomic metabolic energy expenditure (METs) models to deliver personalized route optimization and proactive safety alerts in network-blind mountainous areas.

## Project Structure
- `data/raw/` – Raw CSDI GeoJSON trail/elevation datasets and HKO API JSON snapshots.
- `data/processed/` – Cleaned Sai Kung topological trail graph (`saikung_graph.json`).
- `notebooks/` – Python notebooks for data ingestion, weighted A* + MCDA simulation, and statistical evaluation.
- `docs/` – Client-side PWA source code (HTML/CSS/JS, Leaflet.js, Service Worker, IndexedDB) hosted via GitHub Pages.