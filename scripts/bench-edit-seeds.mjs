const bbox = (width, depth, height) => ({ kind: "bbox", value: [width, depth, height], tol: 0.1 });
const volume = (value) => ({ kind: "volume", value, tol: 2 });
const diameter = (value) => ({ kind: "holeDiameter", value, tol: 0.01 });
const walls = (value) => ({ kind: "thickness", value, tol: 0.2 });
const holes = { kind: "holeCount", value: 2 };

// Original starting dimensions in the paired tasks. The Forma scripts create
// the same initial geometry with the pinned engine's public modelling syntax.
export const EDIT_SEEDS = {
  "I36-hole-edit": {
    forma: "b = box(60,40,20,z0=0) | bevel(vertical,2,segs=16) | cut(cyl(4,22,segs=128,z0=-1))",
    initialChecks: [bbox(60, 40, 20), diameter(8), volume(46926.02)],
    extraFinalChecks: [bbox(60, 40, 20), volume(46360.53)],
  },
  "I37-wall-edit": {
    forma: "b = box(80,60,30,z0=0) | cut(box(76,56,30,z0=2))",
    initialChecks: [bbox(80, 60, 30), walls(2)],
    extraFinalChecks: [bbox(80, 60, 30)],
  },
  "I38-valid-edit": {
    forma: "b = box(60,40,20,z0=0)",
    initialChecks: [bbox(60, 40, 20), volume(48000)],
    extraFinalChecks: [volume(64000)],
  },
  "I39-hole-param": {
    forma: "b = box(50,30,15,z0=0) | cut(cyl(3.75,17,segs=128,z0=-1))",
    initialChecks: [bbox(50, 30, 15), diameter(7.5)],
    extraFinalChecks: [bbox(50, 30, 15)],
  },
  "I40-drift": {
    forma: "b = box(105,50,10,z0=0) | cut(cyl(2,12,segs=128,z0=-1),at=[(-35,0,0),(35,0,0)])",
    initialChecks: [bbox(105, 50, 10), holes],
    extraFinalChecks: [holes],
  },
};
