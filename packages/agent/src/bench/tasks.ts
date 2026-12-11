export interface BenchCheck {
  kind: "bbox" | "volume" | "volumeRel" | "holeDiameter" | "holeCount" | "bodies" | "thickness" | "valid" | "clearance" | "exportRoundTrip" | "noInterference";
  value?: number | number[];
  tol?: number;
}

export interface BenchTask {
  id: string;
  title: string;
  category: string;
  difficulty: "easy" | "medium" | "hard";
  holdout?: boolean;
  prompt: string;
  source: string;
  edit?: { source: string; expect: BenchCheck[]; expectSymbol?: string };
  checks: BenchCheck[];
  export?: { format: string; verify: boolean };
  print?: { profile: string; material: string; expectErrors?: boolean };
}

const box = (w: number, d: number, h: number) => `box(${w}, ${d}, ${h})`;

export const BENCH_TASKS: BenchTask[] = [
  {
    id: "P01-box", title: "Precision box", category: "primitives", difficulty: "easy",
    prompt: "Create a 100 × 50 × 20 mm box. Exact dimensions, valid solid.",
    source: `kml 1\nunits(mm)\nb = ${box(100, 50, 20)}\nassert valid(b)\nassert width(b) == 100\nassert depth(b) == 50\nassert height(b) == 20\nassert volume(b) == 100000`,
    checks: [{ kind: "bbox", value: [100, 50, 20], tol: 0.5 }, { kind: "volume", value: 100000, tol: 1 }],
  },
  {
    id: "P02-cylinder", title: "Cylinder", category: "primitives", difficulty: "easy",
    prompt: "A cylinder with radius 10 mm and height 40 mm.",
    source: `kml 1\nunits(mm)\nc = cylinder(10, 40)\nassert valid(c)\nassert height(c) == 40\nassert near(volume(c), 12566.37, 1)`,
    checks: [{ kind: "bbox", value: [20, 20, 40], tol: 0.5 }, { kind: "volume", value: Math.PI * 100 * 40, tol: 2 }],
  },
  {
    id: "P03-sphere", title: "Sphere", category: "primitives", difficulty: "easy",
    prompt: "A 15 mm radius sphere.",
    source: `kml 1\nunits(mm)\ns = sphere(15)\nassert valid(s)\nassert near(volume(s), 14137.17, 2)`,
    checks: [{ kind: "bbox", value: [30, 30, 30], tol: 0.5 }, { kind: "volume", value: (4 / 3) * Math.PI * 15 ** 3, tol: 3 }],
  },
  {
    id: "P04-lprofile", title: "L-profile extrusion", category: "primitives", difficulty: "medium",
    prompt: "An L-shaped bracket profile 40×30 mm, 10 mm wide, wall legs 10 mm.",
    source: `kml 1\nunits(mm)\np = polygon([(0,0),(40,0),(40,10),(10,10),(10,30),(0,30)], plane=xy)\nb = p |> extrude(10)\nassert valid(b)\nassert width(b) == 40\nassert depth(b) == 30\nassert height(b) == 10\nassert volume(b) == 6000`,
    checks: [{ kind: "bbox", value: [40, 30, 10], tol: 0.5 }, { kind: "volume", value: 6000, tol: 1 }],
  },
  {
    id: "P05-hole", title: "Through hole", category: "primitives", difficulty: "easy",
    prompt: "A 60 × 40 × 20 plate with one centred 8 mm through hole.",
    source: `kml 1\nunits(mm)\nb = ${box(60, 40, 20)} |> hole(d=8, at=(0,0))\nassert valid(b)\nassert diameter(holes(d=8)) == 8\nassert near(volume(b), 46994.69, 1)`,
    checks: [{ kind: "volume", value: 48000 - Math.PI * 16 * 20, tol: 2 }, { kind: "holeDiameter", value: 8, tol: 0.01 }],
  },
  {
    id: "P06-fourholes", title: "Four-hole pattern", category: "primitives", difficulty: "medium",
    prompt: "100 × 60 × 20 plate with four 4 mm through holes 40 mm x 20 mm from centre.",
    source: `kml 1\nunits(mm)\nb = ${box(100, 60, 20)} |> holes(d=4, at=[(-40,-20),(40,-20),(-40,20),(40,20)])\nassert valid(b)\nassert hole_count(b) == 4\nassert near(volume(b), 118994.69, 2)`,
    checks: [{ kind: "volume", value: 120000 - 4 * Math.PI * 4 * 20, tol: 2 }, { kind: "holeCount", value: 4 }],
  },
  {
    id: "P07-fillet", title: "Vertical edge fillets", category: "primitives", difficulty: "medium",
    prompt: "80 × 50 × 20 box with 5 mm fillets on all four vertical edges.",
    source: `kml 1\nunits(mm)\nb = ${box(80, 50, 20)} |> fillet(edges.vertical, r=5)\nassert valid(b)\nassert near(volume(b), 79570.8, 5)`,
    checks: [{ kind: "volume", value: 80000 - 4 * (25 - Math.PI * 25 / 4) * 20, tol: 5 }],
  },
  {
    id: "P08-chamfer", title: "Vertical chamfers", category: "primitives", difficulty: "medium",
    prompt: "80 × 50 × 20 box with 2 mm chamfers on all vertical edges.",
    source: `kml 1\nunits(mm)\nb = ${box(80, 50, 20)} |> chamfer(edges.vertical, d=2)\nassert valid(b)\nassert near(volume(b), 79840, 5)`,
    checks: [{ kind: "volume", value: 80000 - 4 * (2 * 2 / 2) * 20, tol: 5 }],
  },
  {
    id: "C09-enclosure", title: "Open enclosure", category: "containers", difficulty: "medium",
    prompt: "An open-top 100 × 60 × 30 enclosure with 2 mm walls.",
    source: `kml 1\nunits(mm)\nb = ${box(100, 60, 30)} |> shell(t=2, open=faces.top)\nassert valid(b)\nassert height(b) == 30\nassert thickness(b) >= 1.8`,
    checks: [{ kind: "bbox", value: [100, 60, 30], tol: 0.5 }, { kind: "thickness", value: 2, tol: 0.2 }],
  },
  {
    id: "C10-tray", title: "Rounded tray", category: "containers", difficulty: "medium",
    prompt: "A 120 × 80 × 25 tray, 3 mm walls, 4 mm vertical fillets, open top.",
    source: `kml 1\nunits(mm)\nb = ${box(120, 80, 25)} |> fillet(edges.vertical, r=4) |> shell(t=3, open=faces.top)\nassert valid(b)\nassert height(b) == 25`,
    checks: [{ kind: "bbox", value: [120, 80, 25], tol: 0.5 }, { kind: "thickness", value: 3, tol: 0.4 }],
  },
  {
    id: "C11-cup", title: "Cylindrical cup", category: "containers", difficulty: "medium",
    prompt: "A 40 mm diameter, 50 mm tall cup with a 2 mm wall, open top.",
    source: `kml 1\nunits(mm)\nc = cylinder(20, 50) |> shell(t=2, open=faces.top)\nassert valid(c)\nassert height(c) == 50`,
    checks: [{ kind: "bbox", value: [40, 40, 50], tol: 0.5 }, { kind: "thickness", value: 2, tol: 0.3 }],
  },
  {
    id: "C12-bracket", title: "Wall bracket", category: "household", difficulty: "medium",
    prompt: "An L wall bracket 50×40 mm, 8 mm thick, two 5 mm mounting holes.",
    source: `kml 1\nunits(mm)\np = polygon([(0,0),(50,0),(50,8),(8,8),(8,40),(0,40)], plane=xy)\nb = p |> extrude(25) |> holes(d=5, at=[(-18,-15),(-18,15)])\nassert valid(b)\nassert width(b) == 50`,
    checks: [{ kind: "bbox", value: [50, 40, 25], tol: 0.5 }, { kind: "holeCount", value: 2 }],
  },
  {
    id: "C13-soapdish", title: "Soap dish with drain", category: "household", difficulty: "medium",
    prompt: "A 90 × 60 × 18 soap dish, 2 mm walls, open top, three 4 mm drain holes.",
    source: `kml 1\nunits(mm)\nb = ${box(90, 60, 18)} |> holes(d=4, at=[(-25,0),(0,0),(25,0)]) |> shell(t=2, open=faces.top)\nassert valid(b)\nassert hole_count(b) == 3`,
    checks: [{ kind: "bbox", value: [90, 60, 18], tol: 0.5 }, { kind: "holeCount", value: 3 }],
  },
  {
    id: "C14-phonestand", title: "Phone stand", category: "household", difficulty: "hard",
    prompt: "A phone stand 70 mm long, 60 mm tall, 60 mm wide, with a 12 mm slot.",
    source: `kml 1\nunits(mm)\np = polygon([(0,0),(70,0),(70,10),(20,10),(20,60),(8,60),(8,10),(0,10)], plane=xz)\nb = p |> extrude(60) |> subtract(box(12, 25, 60) |> translate(0, 0, 25))\nassert valid(b)\nassert height(b) == 60`,
    checks: [{ kind: "bbox", value: [70, 60, 60], tol: 0.5 }],
  },
  {
    id: "C15-planter", title: "Planter with drain", category: "household", difficulty: "hard",
    prompt: "A 70 mm diameter, 60 mm tall planter with 2.5 mm walls and an open top.",
    source: `kml 1\nunits(mm)\nc = cylinder(35, 60) |> shell(t=2.5, open=faces.top)\nassert valid(c)\nassert height(c) == 60`,
    checks: [{ kind: "bbox", value: [70, 70, 60], tol: 0.5 }, { kind: "thickness", value: 2.5, tol: 0.4 }],
  },
  {
    id: "M16-bushing", title: "Bushing", category: "mechanical", difficulty: "easy",
    prompt: "A 30 mm OD, 12 mm ID, 25 mm long bushing.",
    source: `kml 1\nunits(mm)\nb = cylinder(15, 25) |> hole(d=12, at=(0,0))\nassert valid(b)\nassert diameter(holes(d=12)) == 12`,
    checks: [{ kind: "bbox", value: [30, 30, 25], tol: 0.5 }, { kind: "holeDiameter", value: 12, tol: 0.01 }],
  },
  {
    id: "M17-flange", title: "Bolt flange", category: "mechanical", difficulty: "medium",
    prompt: "A 90 mm flange, 10 mm thick, 30 mm bore, four 6 mm bolt holes on a 70 mm circle.",
    source: `kml 1\nunits(mm)\nb = cylinder(45, 10) |> hole(d=30, at=(0,0)) |> holes(d=6, at=[(-35,0),(35,0),(0,-35),(0,35)])\nassert valid(b)\nassert hole_count(b) == 5`,
    checks: [{ kind: "bbox", value: [90, 90, 10], tol: 0.5 }, { kind: "holeCount", value: 5 }],
  },
  {
    id: "M18-counterbore", title: "Counterbored hole", category: "mechanical", difficulty: "medium",
    prompt: "A 60 × 40 × 20 plate with a 10 mm counterbore 6 mm deep and a 5 mm through hole.",
    source: `kml 1\nunits(mm)\nb = ${box(60, 40, 20)} |> hole(d=5, at=(0,0)) |> hole(d=10, at=(0,0), through=false, depth=6)\nassert valid(b)\nassert hole_count(b) == 2`,
    checks: [{ kind: "bbox", value: [60, 40, 20], tol: 0.5 }, { kind: "holeCount", value: 2 }],
  },
  {
    id: "M19-spacer", title: "Spacer", category: "mechanical", difficulty: "easy",
    prompt: "A 20 mm OD, 8 mm ID, 15 mm long spacer.",
    source: `kml 1\nunits(mm)\nb = cylinder(10, 15) |> hole(d=8, at=(0,0))\nassert valid(b)\nassert volume(b) > 0`,
    checks: [{ kind: "bbox", value: [20, 20, 15], tol: 0.5 }, { kind: "volume", value: Math.PI * (100 - 16) * 15, tol: 5 }],
  },
  {
    id: "M20-gear", title: "Parametric gear", category: "mechanical", difficulty: "hard",
    prompt: "A gear with module 2, 24 teeth, 10 mm thick, 8 mm bore.",
    source: `kml 1\nunits(mm)\ng = gear(module=2, teeth=24, thickness=10, bore=8)\nassert valid(g)\nassert hole_count(g) >= 0`,
    checks: [{ kind: "bbox", value: [52, 52, 10], tol: 2 }, { kind: "holeDiameter", value: 8, tol: 0.01 }],
  },
  {
    id: "M21-dovetail", title: "Dovetail block", category: "mechanical", difficulty: "medium",
    prompt: "A 40 × 30 × 20 block with a dovetail slot across the top.",
    source: `kml 1\nunits(mm)\nb = dovetail(width=40, height=30, depth=20, neck=20)\nassert valid(b)`,
    checks: [{ kind: "bbox", value: [40, 30, 20], tol: 0.5 }],
  },
  {
    id: "M22-bearing", title: "Bearing seat", category: "mechanical", difficulty: "hard",
    prompt: "A bearing seat for a 22 mm OD, 8 mm ID bearing, 7 mm wide, in a 50 mm plate.",
    source: `kml 1\nunits(mm)\nb = bearing_seat(od=22, id=8, width=7, plate=50, thickness=13)\nassert valid(b)`,
    checks: [{ kind: "bbox", value: [50, 50, 13], tol: 0.5 }],
  },
  {
    id: "M23-snap", title: "Snap hook", category: "mechanical", difficulty: "hard",
    prompt: "A cantilever snap hook 30 mm long, 20 mm tall, 8 mm wide, 4 mm hook.",
    source: `kml 1\nunits(mm)\nb = snap_hook(length=30, base=3, height=20, hook=4, thickness=8)\nassert valid(b)`,
    checks: [{ kind: "bbox", value: [30, 8, 20], tol: 0.5 }],
  },
  {
    id: "M24-hinge", title: "Hinge leaf", category: "mechanical", difficulty: "hard",
    prompt: "A 40 mm hinge leaf, 30 mm wide, 3 mm plate, 5 mm barrel, 2 mm pin.",
    source: `kml 1\nunits(mm)\nh = hinge(length=40, width=30, plate=3, barrel=5, pin=2)\nassert valid(h)`,
    checks: [{ kind: "bodies", value: 1 }, { kind: "valid", value: 1 }],
  },
  {
    id: "M25-thread", title: "Swept helical thread", category: "mechanical", difficulty: "hard",
    prompt: "A 10 mm rod, 9 mm long, with a swept helical V-thread at 1.5 mm pitch.",
    source: `kml 1\nunits(mm)\nr = cylinder(4.08, 9) |> thread(major=10, pitch=1.5, length=9)\nassert valid(r)\nassert near(width(r), 10mm, 0.05)\nassert near(height(r), 9mm, 0.01)`,
    checks: [{ kind: "bbox", value: [10, 10, 9], tol: 0.1 }, { kind: "valid", value: 1 }],
  },
  {
    id: "M26-pillow", title: "Pillow block", category: "mechanical", difficulty: "hard",
    prompt: "A 70 × 40 × 40 pillow block with a 30 mm boss.",
    source: `kml 1\nunits(mm)\nbase = ${box(70, 40, 40)}\nboss = cylinder(15, 20) |> translate(35, 20, 40)\nb = base |> union(boss)\nassert valid(b)\nassert height(b) == 60`,
    checks: [{ kind: "valid", value: 1 }, { kind: "bbox", value: [70, 40, 60], tol: 0.5 }],
  },
  {
    id: "M27-shaft", title: "Stepped shaft", category: "mechanical", difficulty: "medium",
    prompt: "A stepped shaft: 20 mm diameter 50 mm long, with a 12 mm diameter 20 mm long end.",
    source: `kml 1\nunits(mm)\nbody = cylinder(10, 50) |> union(cylinder(6, 20) |> translate(0, 0, 50))\nassert valid(body)`,
    checks: [{ kind: "bbox", value: [20, 20, 70], tol: 0.5 }],
  },
  {
    id: "M28-keyway", title: "Keyway shaft", category: "mechanical", difficulty: "hard",
    prompt: "A 25 mm diameter, 60 mm shaft with a 6 mm keyway 30 mm long.",
    source: `kml 1\nunits(mm)\nshaft = cylinder(12.5, 60)\nkey = ${box(6, 4, 30)} |> translate(-3, 10, 15)\nbody = shaft |> subtract(key)\nassert valid(body)`,
    checks: [{ kind: "bbox", value: [25, 25, 60], tol: 0.5 }],
  },
  {
    id: "A29-assembly", title: "Pin above plate", category: "assemblies", difficulty: "medium",
    prompt: "A 60 × 40 × 10 plate and a 10 mm pin standing 20 mm above it; no interference.",
    source: `kml 1\nunits(mm)\nplate = ${box(60, 40, 10)}\npin = cylinder(5, 20) |> translate(30, 20, 10)\nassert valid(plate)\nassert valid(pin)\nassert no_interference(plate, pin)`,
    checks: [{ kind: "bodies", value: 2 }, { kind: "noInterference", value: 1 }],
  },
  {
    id: "A30-mirror", title: "Mirrored part", category: "assemblies", difficulty: "medium",
    prompt: "A 20 × 20 × 30 L bracket mirrored across the X axis.",
    source: `kml 1\nunits(mm)\nb = ${box(20, 20, 30)}\nm = b |> mirror(axis.x)\nassert valid(b)\nassert valid(m)`,
    checks: [{ kind: "bodies", value: 2 }],
  },
  {
    id: "A31-linear", title: "Linear body pattern", category: "assemblies", difficulty: "medium",
    prompt: "Three 20 mm cubes spaced 30 mm along X.",
    source: `kml 1\nunits(mm)\nb = ${box(20, 20, 20)} |> linear(count=3, spacing=30, axis.x)\nassert valid(b)`,
    checks: [{ kind: "bodies", value: 3 }],
  },
  {
    id: "A32-circular", title: "Circular body pattern", category: "assemblies", difficulty: "hard",
    prompt: "Four 10 mm cubes on a 40 mm bolt circle around Z.",
    source: `kml 1\nunits(mm)\nb = ${box(10, 10, 10)} |> translate(40, 0, 0) |> circular(count=4, angle=360, axis.z)\nassert valid(b)`,
    checks: [{ kind: "bodies", value: 4 }],
  },
  {
    id: "A33-revolve", title: "Revolved ring", category: "curves", difficulty: "hard",
    prompt: "Revolve a rectangular profile 5..10 mm from the axis through 360° to make a ring.",
    source: `kml 1\nunits(mm)\np = polygon([(0,5),(10,5),(10,10),(0,10)], plane=xy)\nr = p |> revolve(angle=360)\nassert valid(r)`,
    checks: [{ kind: "bbox", value: [10, 20, 20], tol: 0.5 }],
  },
  {
    id: "A34-symmetric", title: "Symmetric plate", category: "curves", difficulty: "medium",
    prompt: "A symmetric 80 × 50 × 10 plate with two 6 mm holes at ±20 mm X.",
    source: `kml 1\nunits(mm)\nb = ${box(80, 50, 10)} |> holes(d=6, at=[(-20,0),(20,0)])\nassert valid(b)\nassert symmetry(b, axis.x)`,
    checks: [{ kind: "holeCount", value: 2 }],
  },
  {
    id: "A35-clearance", title: "0.3 mm clearance", category: "assemblies", difficulty: "medium",
    prompt: "Two 20 mm cubes separated by exactly 0.3 mm; assert clearance.",
    source: `kml 1\nunits(mm)\na = ${box(20, 20, 10)}\nb = ${box(20, 20, 10)} |> translate(20.3, 0, 0)\nassert valid(a)\nassert valid(b)\nassert clearance(a, b) >= 0.29mm\nassert no_interference(a, b)`,
    checks: [{ kind: "clearance", value: 0.3, tol: 0.02 }, { kind: "noInterference", value: 1 }],
  },
  {
    id: "I36-hole-edit", title: "Incremental hole edit", category: "incremental", difficulty: "medium",
    prompt: "Change an 8 mm hole to 10 mm without rebuilding other features.",
    source: `kml 1\nunits(mm)\nb = ${box(60, 40, 20)} |> fillet(edges.vertical, r=2) |> hole(d=8, at=(0,0)) @h1\nassert valid(b)\nassert diameter(h1) == 8mm\nassert near(volume(b), 46926.02, 2)`,
    edit: { source: `set h1.diameter = 10\nassert diameter(h1) == 10mm`, expect: [{ kind: "holeDiameter", value: 10, tol: 0.01 }], expectSymbol: "h1" },
    checks: [{ kind: "holeDiameter", value: 8, tol: 0.01 }],
  },
  {
    id: "I37-wall-edit", title: "Incremental wall edit", category: "incremental", difficulty: "medium",
    prompt: "Increase enclosure wall thickness from 2 mm to 3 mm without changing outer size.",
    source: `kml 1\nunits(mm)\nb = ${box(80, 60, 30)} |> shell(t=2, open=faces.top)\nassert valid(b)\nassert height(b) == 30`,
    edit: { source: `set b.thickness = 3\nassert thickness(b) >= 2.8mm`, expect: [{ kind: "thickness", value: 3, tol: 0.3 }] },
    checks: [{ kind: "bbox", value: [80, 60, 30], tol: 0.5 }],
  },
  {
    id: "I38-valid-edit", title: "Dimensional edit", category: "incremental", difficulty: "easy",
    prompt: "Lengthen a 60 mm part to 80 mm keeping depth and height.",
    source: `kml 1\nunits(mm)\nb = ${box(60, 40, 20)}\nassert valid(b)\nassert width(b) == 60`,
    edit: { source: `set b.width = 80\nassert width(b) == 80`, expect: [{ kind: "bbox", value: [80, 40, 20], tol: 0.5 }] },
    checks: [{ kind: "bbox", value: [60, 40, 20], tol: 0.5 }],
  },
  {
    id: "I39-hole-param", title: "Hole parameter correction", category: "correction", difficulty: "medium",
    prompt: "A part was built with a 7.5 mm hole; correct it to 8 mm and keep everything else.",
    source: `kml 1\nunits(mm)\nb = ${box(50, 30, 15)} |> hole(d=7.5, at=(0,0)) @h1\nassert valid(b)\nassert diameter(h1) == 7.5mm`,
    edit: { source: `set h1.diameter = 8\nassert diameter(h1) == 8mm`, expect: [{ kind: "holeDiameter", value: 8, tol: 0.01 }], expectSymbol: "h1" },
    checks: [{ kind: "holeDiameter", value: 7.5, tol: 0.01 }],
  },
  {
    id: "I40-drift", title: "Correct dimensional drift", category: "correction", difficulty: "hard",
    prompt: "A 100 mm plate was built at 105 mm; correct it to 100 mm and keep the holes.",
    source: `kml 1\nunits(mm)\nb = ${box(105, 50, 10)} |> holes(d=4, at=[(-35,0),(35,0)])\nassert valid(b)\nassert width(b) == 105`,
    edit: { source: `set b.width = 100\nassert width(b) == 100`, expect: [{ kind: "bbox", value: [100, 50, 10], tol: 0.5 }] },
    checks: [{ kind: "bbox", value: [105, 50, 10], tol: 0.5 }],
  },
  {
    id: "F41-printbracket", title: "Printable bracket", category: "printing", difficulty: "hard",
    prompt: "A printable 60 × 40 × 30 bracket with 3 mm walls and no thin features.",
    source: `kml 1\nunits(mm)\nb = ${box(60, 40, 30)} |> shell(t=3, open=faces.top)\nassert valid(b)\nassert thickness(b) >= 2.8`,
    checks: [{ kind: "bbox", value: [60, 40, 30], tol: 0.5 }, { kind: "thickness", value: 3, tol: 0.3 }],
    print: { profile: "bambu-x1c", material: "pla" },
  },
  {
    id: "F42-overhang", title: "Overhang awareness", category: "printing", difficulty: "medium",
    prompt: "A 50 × 50 × 30 L bracket; report support needs for FDM.",
    source: `kml 1\nunits(mm)\np = polygon([(0,0),(50,0),(50,8),(8,8),(8,30),(0,30)], plane=xz)\nb = p |> extrude(50)\nassert valid(b)`,
    checks: [{ kind: "valid", value: 1 }],
    print: { profile: "bambu-x1c", material: "pla" },
  },
  {
    id: "E43-stl", title: "STL export", category: "interop", difficulty: "easy",
    prompt: "Export a 40 × 30 × 20 part as a verified manifold STL.",
    source: `kml 1\nunits(mm)\nb = ${box(40, 30, 20)} |> hole(d=5, at=(0,0))\nassert valid(b)\nexport(b, "part.stl")`,
    export: { format: "stl", verify: true },
    checks: [{ kind: "exportRoundTrip", value: 1 }],
  },
  {
    id: "E44-3mf", title: "3MF export", category: "interop", difficulty: "easy",
    prompt: "Export a 40 mm flange as 3MF with millimetre units.",
    source: `kml 1\nunits(mm)\nb = cylinder(20, 10) |> hole(d=10, at=(0,0))\nassert valid(b)\nexport(b, "part.3mf")`,
    export: { format: "3mf", verify: true },
    checks: [{ kind: "exportRoundTrip", value: 1 }],
  },
  {
    id: "E45-step", title: "Analytic STEP export", category: "interop", difficulty: "medium",
    prompt: "Export a filleted part as STEP with analytic cylindrical/planar surfaces.",
    source: `kml 1\nunits(mm)\nb = ${box(50, 30, 20)} |> fillet(edges.vertical, r=3) |> hole(d=8, at=(0,0))\nassert valid(b)\nexport(b, "part.step")`,
    export: { format: "step", verify: true },
    checks: [{ kind: "exportRoundTrip", value: 1 }],
  },
  {
    id: "E46-glb", title: "GLB export", category: "interop", difficulty: "medium",
    prompt: "Export a part as GLB with correct millimetre round-trip dimensions.",
    source: `kml 1\nunits(mm)\nb = ${box(30, 20, 10)}\nassert valid(b)\nexport(b, "part.glb")`,
    export: { format: "glb", verify: true },
    checks: [{ kind: "exportRoundTrip", value: 1 }],
  },
  {
    id: "P47-grid", title: "Vented grid plate", category: "printing", difficulty: "medium",
    prompt: "A 80 × 80 × 5 plate with a 3 × 3 grid of 6 mm holes at 20 mm pitch.",
    source: `kml 1\nunits(mm)\nb = ${box(80, 80, 5)} |> holes(d=6, at=[(-20,-20),(0,-20),(20,-20),(-20,0),(0,0),(20,0),(-20,20),(0,20),(20,20)])\nassert valid(b)\nassert hole_count(b) == 9`,
    checks: [{ kind: "holeCount", value: 9 }, { kind: "bbox", value: [80, 80, 5], tol: 0.5 }],
  },
  {
    id: "P48-fancover", title: "Fan cover", category: "printing", difficulty: "hard",
    prompt: "A 120 mm square, 5 mm plate, 100 mm centre bore and four 4 mm screw holes on a 110 mm square.",
    source: `kml 1\nunits(mm)\nb = ${box(120, 120, 5)} |> hole(d=100, at=(0,0)) |> holes(d=4, at=[(-55,-55),(55,-55),(-55,55),(55,55)])\nassert valid(b)\nassert hole_count(b) == 5`,
    checks: [{ kind: "holeCount", value: 5 }, { kind: "bbox", value: [120, 120, 5], tol: 0.5 }],
  },
  {
    id: "X49-enclosure", title: "Complete enclosure", category: "integration", difficulty: "hard", holdout: true,
    prompt: "A complete 90 × 60 × 35 electronics enclosure with 2 mm walls, open top, 4 corner bosses and 4 lid holes.",
    source: `kml 1
units(mm)
# Fixture-only references: 10 mm boss OD, 30 mm height from z=1, centers x=6/84, y=6/54 mm, 3 mm lid bores. No separate lid.
housing = ${box(90, 60, 35)} |> shell(t=2, open=faces.top)
bossSW = cylinder(5, 30) |> translate(6, 6, 1) @boss_sw
bossSE = cylinder(5, 30) |> translate(84, 6, 1) @boss_se
bossNW = cylinder(5, 30) |> translate(6, 54, 1) @boss_nw
bossNE = cylinder(5, 30) |> translate(84, 54, 1) @boss_ne
housing = housing |> union(bossSW)
housing = housing |> union(bossSE)
housing = housing |> union(bossNW)
housing = housing |> union(bossNE)
housing = housing |> holes(d=3, at=[(-39,-24),(39,-24),(-39,24),(39,24)], face=faces.bottom)
assert valid(housing)
assert width(housing) == 90
assert depth(housing) == 60
assert height(housing) == 35
assert hole_count(housing) == 4
assert diameter(holes(d=3)) == 3
assert thickness(housing) >= 1.8
assert volume(housing) > 30072
assert volume(housing) < 189000`,
    checks: [
      { kind: "bbox", value: [90, 60, 35], tol: 0.5 },
      { kind: "holeCount", value: 4 },
      { kind: "holeDiameter", value: 3, tol: 0.01 },
      { kind: "thickness", value: 2, tol: 0.2 },
      { kind: "bodies", value: 1 },
    ],
  },
  {
    id: "X50-gearbox", title: "Gear and housing", category: "integration", difficulty: "hard", holdout: true,
    prompt: "A 60 × 50 × 20 housing with a 12 mm shaft bore and a 2 mm wall, plus a 20-tooth gear.",
    source: `kml 1
units(mm)
housing = ${box(60, 50, 20)} |> shell(t=2, open=faces.top) |> hole(d=12, at=(0,0), face=faces.bottom)
assert valid(housing)
assert width(housing) == 60
assert depth(housing) == 50
assert height(housing) == 20
assert thickness(housing) >= 1.8
assert hole_count(housing) == 1
assert diameter(holes(d=12)) == 12
gear = gear(module=1.5, teeth=20, thickness=8, bore=12)
assert valid(gear)
assert hole_count(gear) == 1
assert diameter(holes(d=12)) == 12
assert width(gear) > 32.9
assert depth(gear) > 32.9
assert height(gear) == 8
gear = gear |> translate(100, 0, 0)
assert valid(gear)
assert no_interference(housing, gear)`,
    checks: [
      { kind: "bodies", value: 2 },
      { kind: "holeCount", value: 2 },
      { kind: "holeDiameter", value: 12, tol: 0.01 },
      { kind: "thickness", value: 2, tol: 0.2 },
      { kind: "noInterference", value: 1 },
    ],
  },
];

export const BENCH_CATEGORIES = [...new Set(BENCH_TASKS.map((t) => t.category))];
