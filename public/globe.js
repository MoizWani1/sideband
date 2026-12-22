"use strict";

const deviceGlobe = (() => {
  const rad = Math.PI / 180;
  const svg = document.querySelector(".globe");
  const grid = document.getElementById("map-grid");
  const coast = document.getElementById("map-coast");
  const route = document.getElementById("map-link");
  const selfPin = document.getElementById("map-self");
  const peerPin = document.getElementById("map-peer");
  const graticule = [];
  let coastline = [];
  let pins = [null, null];

  function vector(lon, lat) {
    const l = lon * rad;
    const p = lat * rad;
    return [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)];
  }

  const blend = (a, b, t) => a.map((coord, i) => coord + (b[i] - coord) * t);
  const dot = (a, b) => a.reduce((sum, coord, i) => sum + coord * b[i], 0);
  const length = (a) => Math.hypot(...a);
  const normalize = (a) => a.map(coord => coord / length(a));

  for (let lon = -180; lon < 180; lon += 30) {
    graticule.push(Array.from({length: 91}, (_, i) => vector(lon, i * 2 - 90)));
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    graticule.push(Array.from({length: 181}, (_, i) => vector(i * 2 - 180, lat)));
  }

  function redraw() {
    const markers = pins.map(pin => pin && vector(pin.lon, pin.lat));
    const [a, b] = markers;
    let forward = a || b || vector(18, 23);
    if (a && b) {
      const midpoint = blend(a, b, 0.5);
      if (length(midpoint) > 0.0001) forward = normalize(midpoint);
      else forward = vector(pins[0].lon + 90, 0);
    }
    const lon = Math.atan2(forward[1], forward[0]);
    const lat = Math.asin(Math.max(-1, Math.min(1, forward[2])));
    const east = [-Math.sin(lon), Math.cos(lon), 0];
    const north = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)];
    const project = point => [142 + 92 * dot(point, east), 113 - 92 * dot(point, north)];

    function path(lines) {
      const parts = [];
      const plot = (op, p) => {
        const [x, y] = project(p);
        parts.push(`${op}${x.toFixed(1)} ${y.toFixed(1)}`);
      };
      for (const line of lines) {
        let previous;
        let lastDepth;
        for (const point of line) {
          const depth = dot(point, forward);
          if (previous && (depth >= 0) !== (lastDepth >= 0)) {
            const edge = normalize(blend(previous, point, lastDepth / (lastDepth - depth)));
            plot(depth >= 0 ? "M" : "L", edge);
          }
          if (depth >= 0) plot(previous ? "L" : "M", point);
          previous = point;
          lastDepth = depth;
        }
      }
      return parts.join("");
    }

    grid.setAttribute("d", path(graticule));
    coast.setAttribute("d", path(coastline));
    const curve = a && b && length(blend(a, b, 0.5)) > 0.0001
      ? [Array.from({length: 33}, (_, i) => normalize(blend(a, b, i / 32)))] : [];
    route.setAttribute("d", path(curve));
    [selfPin, peerPin].forEach((pin, index) => {
      const point = markers[index];
      pin.toggleAttribute("hidden", !point);
      if (!point) return;
      const [x, y] = project(point);
      pin.setAttribute("cx", x);
      pin.setAttribute("cy", y);
    });
    svg.setAttribute("aria-label", a && b ? "Globe showing the approximate locations of both devices."
      : a ? "Globe showing the approximate location of this device."
      : b ? "Globe showing the approximate location of the paired device."
      : "Globe. No device location shared.");
  }

  fetch("/coastline.json").then(response => {
    if (!response.ok) throw Error();
    return response.json();
  }).then(lines => {
    coastline = lines.map(line => line.map(([lon, lat]) => vector(lon, lat)));
    redraw();
  }).catch(() => {});
  redraw();

  return (local, peer) => {
    if (local === pins[0] && peer === pins[1]) return;
    pins = [local, peer];
    redraw();
  };
})();
