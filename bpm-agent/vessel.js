import * as T from './vendor/three/build/three.module.min.js';

const mm = 0.001;
const waterline = 25;
const material = (color, roughness = .63, metalness = .08) => new T.MeshStandardMaterial({color, roughness, metalness});
const coating = (color, roughness) => new T.MeshPhysicalMaterial({color,roughness,metalness:.02,clearcoat:.22,clearcoatRoughness:.36});
const hullBlue = coating(0x32647a,.42);
const coverBlue = coating(0x497b8e,.39);
const deck = material(0x354751,.64,.08);
const hatch = coating(0x6c8b97,.42);
const armBlue = coating(0x39768c,.36);
const steel = material(0xb0b5b7, .29, .85);
const rubber = material(0x20272b,.87,0);
const brass = material(0xb9924d, .36, .66);
const signal = material(0xe7a54b);
const glass = new T.MeshBasicMaterial({color: 0x9aebdb});

export const bowOptics = {width:640, height:360, fov:69, downRad:.085, mount:new T.Vector3(.074, .072, 0)};

export const tools = {
  camera: {name: '相机与灯', length: .022},
  probe: {name: '电位探头', length: .032},
  thickness: {name: '测厚探头', length: .025},
  brush: {name: '圆刷', length: .031},
  gripper: {name: '两指夹爪', length: .035},
  socket: {name: '套筒', length: .031},
};
export const jointLimits = [[-90, 90], [-70, 100], [-140, 140]];
const yawBaseHeight = .0492;
const shoulderHeight = .0708;
export const armGeometry = {
  baseX: -.035, shoulderZ: yawBaseHeight + shoulderHeight, upper: .09, forearm: .095,
};
const rad = Math.PI / 180;

function add(parent, geometry, mat, x = 0, y = 0, z = 0) {
  const object = new T.Mesh(geometry, mat);
  object.position.set(x, y, z);
  object.castShadow = object.receiveShadow = mat.isMeshStandardMaterial;
  parent.add(object);
  return object;
}

function box(parent, dimensions, mat, position) {
  const [w,h,d] = dimensions;
  // Small manufactured edge bevels catch light while preserving the outer dimensions.
  const r = Math.min(.00065,w*.09,h*.09,d*.09);
  const shape = new T.Shape();
  shape.moveTo(-w/2+r,-h/2+r);
  shape.lineTo(w/2-r,-h/2+r);
  shape.lineTo(w/2-r,h/2-r);
  shape.lineTo(-w/2+r,h/2-r);
  shape.closePath();
  const geometry = new T.ExtrudeGeometry(shape,{depth:d-2*r,bevelEnabled:true,bevelThickness:r,bevelSize:r,bevelSegments:2,steps:1,curveSegments:1});
  geometry.translate(0,0,-d/2+r);
  return add(parent, geometry, mat, ...position);
}

function cylinder(parent, radius, length, mat, position, axis = 'y') {
  const object = add(parent, new T.CylinderGeometry(radius, radius, length, 20), mat, ...position);
  if (axis === 'x') object.rotation.z = -Math.PI / 2;
  if (axis === 'z') object.rotation.x = Math.PI / 2;
  return object;
}

function group(parent, x = 0, y = 0, z = 0) {
  const object = new T.Group();
  object.position.set(x, y, z);
  parent.add(object);
  return object;
}

// Boat_Assembly source, hull_outline(). Units are original CAD millimetres.
function floatOutline(z, sign) {
  const cy = sign * 71.5;
  const h = Math.min(z, 15);
  const b = 11 + h - h * h / 30;
  const u = Math.min(z / 32, 1);
  const nose = 69 + 16 * (2 * u - u * u);
  const ring = [];
  for (let a = 180; a <= 270; a += 3) ring.push([-85 + 10 * Math.cos(a * rad), cy - b + 10 + 10 * Math.sin(a * rad)]);
  for (let a = -90; a <= 90; a += 3) ring.push([40 + (nose - 40) * Math.cos(a * rad), cy + b * Math.sin(a * rad)]);
  for (let a = 90; a <= 180; a += 3) ring.push([-85 + 10 * Math.cos(a * rad), cy + b - 10 + 10 * Math.sin(a * rad)]);
  return ring.map(([x, y]) => [x, y + sign * (.2 + 4 * Math.max(0, sign * (y - cy) / b))]);
}

function roundedOutline(x0, x1, y0, y1, radius) {
  const result = [];
  for (const [x, y, first] of [[x1-radius,y0+radius,-90],[x1-radius,y1-radius,0],[x0+radius,y1-radius,90],[x0+radius,y0+radius,180]]) {
    for (let a = first; a <= first + 90; a += 5) result.push([x + radius * Math.cos(a * rad), y + radius * Math.sin(a * rad)]);
  }
  return result;
}

function loft(rings, levels) {
  const n = rings[0].length;
  const vertices = [], triangles = [];
  rings.forEach((ring, k) => ring.forEach(([x, y]) => vertices.push(x * mm, (levels[k] - waterline) * mm, -y * mm)));
  for (let k = 0; k < rings.length - 1; k++) {
    for (let i = 0; i < n; i++) {
      const a = k * n + i, b = k * n + (i + 1) % n;
      triangles.push(a, b, a + n, b, b + n, a + n);
    }
  }
  for (const [ring, top] of [[rings[0], false], [rings.at(-1), true]]) {
    const contour = ring.map(([x, y]) => new T.Vector2(x, y));
    const start = vertices.length / 3;
    const height = top ? levels.at(-1) : levels[0];
    ring.forEach(([x, y]) => vertices.push(x * mm, (height - waterline) * mm, -y * mm));
    for (const [a, b, c] of T.ShapeUtils.triangulateShape(contour, [])) {
      triangles.push(start + a, start + (top ? b : c), start + (top ? c : b));
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(triangles);
  geometry.computeVertexNormals();
  return geometry;
}

function closedPart(parent, outline, lower, upper, mat) {
  return add(parent, loft([outline, outline], [lower, upper]), mat);
}

function hullAssembly(root) {
  const props = [];
  const levels = [...Array.from({length: 16}, (_, i) => i), 18, 21, 24, 27, 30, 32, 48, 64, 68.4, 72];
  for (const side of [-1, 1]) {
    add(root, loft(levels.map(z => floatOutline(z, side)), levels), hullBlue);
    closedPart(root, floatOutline(72, side), 72, 74.2, coverBlue);
    for (const x of [-.073, -.025, .029, .067]) {
      cylinder(root, .0019, .0007, steel, [x, .0495, -side * .0717]);
    }
    const shaft = group(root, -.115, -.003, -side * .0717);
    shaft.rotation.z = Math.PI / 18;
    cylinder(shaft, .0023, .029, steel, [.013, 0, 0], 'x');
    const prop = group(shaft);
    cylinder(prop, .0026, .007, brass, [0, 0, 0], 'x');
    for (let i = 0; i < 3; i++) {
      const blade = group(prop);
      blade.rotation.x = i * 2 * Math.PI / 3;
      const mesh = box(blade, [.002, .008, .0038], brass, [0, .0052, 0]);
      mesh.rotation.y = .35 * side;
    }
    props.push(prop);
  }
  const outline = roundedOutline(-83, 83, -53, 53, 12);
  closedPart(root, outline, 18.2, 68.2, hullBlue);
  closedPart(root, outline, 68.2, 74.2, deck);
  const seam = roundedOutline(-18.3, 79.8, -45.8, 45.8, 8.3);
  const lid = roundedOutline(-18, 79.5, -45.5, 45.5, 8);
  closedPart(root, seam, 74.2, 74.25, rubber);
  closedPart(root, lid, 74.25, 74.36, hatch);
  for (const x of [-12.5, 73.5]) {
    for (const y of [-41.5, 41.5]) cylinder(root, .0019, .0007, steel, [x * mm, .0496, -y * mm]);
  }
  return props;
}

function armAssembly(root) {
  const yaw = group(root, armGeometry.baseX, yawBaseHeight, 0);
  cylinder(root, .017, .004, rubber, [-.035, .050, 0]);
  cylinder(yaw, .014, .009, steel, [0, .005, 0]);
  for (const side of [-1, 1]) {
    box(yaw, [.025, .065, .0038], armBlue, [0, .038, .013 * side]);
    cylinder(yaw, .009, .004, rubber, [0, .0708, .014 * side], 'z');
  }
  const shoulder = group(yaw, 0, shoulderHeight, 0);
  const elbow = group(shoulder, armGeometry.upper, 0, 0);
  for (const [joint, width, offset] of [[shoulder, .027, .012], [elbow, .022, .010]]) {
    for (const side of [-1, 1]) {
      box(joint, [.080, .013, .0035], armBlue, [.043, 0, offset * side]);
      cylinder(joint, .0082, .0035, steel, [0, 0, (offset + .002) * side], 'z');
    }
    box(joint, [.026, .017, width], rubber, [.020, .002, 0]);
    box(joint, [.012, .013, width], armBlue, [.075, 0, 0]);
  }
  cylinder(elbow, .0075, .010, steel, [.09, 0, 0], 'x');
  const mount = group(elbow, armGeometry.forearm);
  const tip = group(mount);
  return {yaw, shoulder, elbow, mount, tip, joints: [0, 22, -42], tool: 'camera', spinning: null, fingers: [], closed: false};
}

export function equip(arm, tool) {
  for (const child of [...arm.mount.children]) {
    if (child === arm.tip) continue;
    child.traverse(object => object.geometry?.dispose());
    arm.mount.remove(child);
  }
  arm.spinning = null;
  arm.fingers = [];
  arm.tool = tool;
  arm.closed = false;
  arm.tip.position.x = tools[tool].length;
  cylinder(arm.mount, .0062, .009, rubber, [.0045, 0, 0], 'x');
  if (tool === 'camera') {
    box(arm.mount, [.014, .014, .018], rubber, [.013, 0, 0]);
    cylinder(arm.mount, .004, .003, glass, [.021, 0, -.003], 'x');
    cylinder(arm.mount, .0025, .002, signal, [.021, 0, .006], 'x');
  } else if (tool === 'brush') {
    cylinder(arm.mount, .0045, .019, steel, [.014, 0, 0], 'x');
    arm.spinning = group(arm.mount, .025);
    cylinder(arm.spinning, .012, .005, rubber, [0, 0, 0], 'x');
    for (let i = 0; i < 9; i++) {
      const angle = i * Math.PI * 2 / 9;
      cylinder(arm.spinning, .0017, .005, signal, [.004, .0085 * Math.cos(angle), .0085 * Math.sin(angle)], 'x');
    }
  } else if (tool === 'gripper') {
    box(arm.mount, [.013, .012, .024], steel, [.012, 0, 0]);
    for (const sign of [-1, 1]) {
      const finger = group(arm.mount, .024, 0, sign * .009);
      box(finger, [.017, .005, .004], rubber, [0, 0, 0]);
      box(finger, [.005, .006, .007], steel, [.008, 0, -sign * .002]);
      arm.fingers.push(finger);
    }
  } else {
    const radius = tool === 'probe' ? .0025 : .0065;
    cylinder(arm.mount, radius, .021, steel, [.016, 0, 0], 'x');
    if (tool === 'probe') {
      cylinder(arm.mount, .001, .007, brass, [.028, 0, 0], 'x');
      cylinder(arm.mount, .0021, .019, signal, [.014, -.005, .006], 'x');
    } else {
      cylinder(arm.mount, tool === 'socket' ? .0075 : .009, .006, rubber, [.026, 0, 0], 'x');
    }
  }
}

export function createASV(id) {
  const root = new T.Group();
  root.name = 'ASV / ' + id;
  const props = hullAssembly(root);
  const arm = armAssembly(root);
  equip(arm, 'camera');
  return {id, root, props, arm, payload: null, stowedCount: 0};
}

export function applyJoints(arm) {
  const [yaw, shoulder, elbow] = arm.joints;
  arm.yaw.rotation.y = yaw * rad;
  arm.shoulder.rotation.z = shoulder * rad;
  arm.elbow.rotation.z = elbow * rad;
  arm.fingers.forEach((finger, i) => { finger.position.z = (i ? 1 : -1) * (arm.closed ? .004 : .009); });
}
