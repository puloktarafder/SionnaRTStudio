import assert from 'node:assert/strict';
import { applyEstimatedHeightScale, parseOsmElements, summarizeBuildingProvenance } from '../src/utils.ts';

// Synthetic OSM payload: one building per height/material provenance class.
const node = (id: number, lat: number, lon: number) => ({ type: 'node', id, lat, lon });
const square = (start: number, lat: number, lon: number) => [
  node(start, lat, lon), node(start + 1, lat, lon + 0.0001), node(start + 2, lat + 0.0001, lon + 0.0001), node(start + 3, lat + 0.0001, lon),
];
const ring = (start: number) => [start, start + 1, start + 2, start + 3, start];
const data = {
  elements: [
    ...square(1, 10.0001, 20.0001), ...square(11, 10.0003, 20.0003), ...square(21, 10.0005, 20.0005),
    { type: 'way', id: 100, nodes: ring(1), tags: { building: 'yes', height: '21.5', 'building:material': 'glass' } },
    { type: 'way', id: 101, nodes: ring(11), tags: { building: 'apartments', 'building:levels': '4' } },
    { type: 'way', id: 102, nodes: ring(21), tags: { building: 'house' } },
  ],
};
const bounds = { south: 10.0, west: 20.0, north: 10.001, east: 20.001 };
const scene = parseOsmElements(data, bounds, { latitude: 10.0005, longitude: 20.0005 });
const byId = Object.fromEntries(scene.map((b) => [b.id, b]));

assert.equal(byId.osm_100.heightSource, 'osm_height');
assert.equal(byId.osm_100.materialSource, 'osm_tag');
assert.equal(byId.osm_100.estimatedBaseHeight, undefined);
assert.equal(byId.osm_101.heightSource, 'osm_levels');
assert.equal(byId.osm_101.height, 14);
assert.equal(byId.osm_102.heightSource, 'type_estimate');
assert.equal(byId.osm_102.materialSource, 'type_estimate');
assert.equal(byId.osm_102.estimatedBaseHeight, byId.osm_102.height);

const summary = summarizeBuildingProvenance(scene);
assert.deepEqual(summary.heightSource, { osm_height: 1, osm_levels: 1, type_estimate: 1, unknown: 0 });
assert.deepEqual(summary.materialSource, { osm_tag: 1, type_estimate: 2, unknown: 0 });

// Sensitivity scaling touches only type estimates and is exactly reversible.
const scaled = applyEstimatedHeightScale(scene, 1.2);
const scaledById = Object.fromEntries(scaled.map((b) => [b.id, b]));
assert.equal(scaledById.osm_100.height, 21.5);
assert.equal(scaledById.osm_101.height, 14);
assert.equal(scaledById.osm_102.height, Math.round(byId.osm_102.height * 1.2 * 100) / 100);
const restored = applyEstimatedHeightScale(scaled, 1.0);
assert.equal(Object.fromEntries(restored.map((b) => [b.id, b])).osm_102.height, byId.osm_102.height);
assert.equal(applyEstimatedHeightScale(scene, 1.0), scene, 'an unchanged scale must keep the array identity (no scene re-upload)');
assert.equal(Object.fromEntries(applyEstimatedHeightScale(scene, 0.01).map((b) => [b.id, b])).osm_102.height, 1.0, 'heights are clamped to 1 m');
assert.throws(() => applyEstimatedHeightScale(scene, 0));

console.log('Building provenance and height-sensitivity checks passed.');
