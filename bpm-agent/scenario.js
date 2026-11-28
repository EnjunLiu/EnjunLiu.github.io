// Dynamics frame in metres: x forward, y left, z up. Only measurements() goes to control.
export const pileRadius = .68;
export const pileTopM = 1.06;
export const boardX = .7033;
export const visualRange = .60;
const twoPi = 2 * Math.PI;

export function stream(seed) {
  let n = seed >>> 0;
  return () => {
    n = (n + 0x6D2B79F5) >>> 0;
    let z = Math.imul(n ^ n >>> 15, n | 1);
    z ^= z + Math.imul(z ^ z >>> 7, z | 61);
    return ((z ^ z >>> 14) >>> 0) / 4294967296;
  };
}

export function normalPair(rng) {
  const radius = Math.sqrt(-2 * Math.log(1 - rng())), angle = twoPi * rng();
  return [radius * Math.cos(angle), radius * Math.sin(angle)];
}

export function buildScenario({mode = 'survey', seed = 0, marks, headingRad, platformYawRad} = {}) {
  if (!['survey','legacy','pool'].includes(mode) || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new RangeError('Invalid scenario mode or unsigned 32-bit seed');
  const rng = stream(seed);
  const vary = span => (2 * rng() - 1) * span;
  const pool = mode === 'pool';
  const survey = mode !== 'legacy';
  const center = pool ? [-.4+vary(.1), vary(.1)] : survey ? [vary(.65), vary(.65)] : [0, 0];
  const [cx, cy] = center;
  // Inside the service plate with clearance for the 12 mm radius disk and all four bolts.
  const markerLocal = [boardX, .061 + (survey ? vary(.043) : 0), .075 + (survey ? vary(.033) : 0)];
  const sampledYaw = survey ? vary(marks && !pool ? Math.PI : .58) : 0;
  const panelYaw = platformYawRad ?? sampledYaw;
  const cs = Math.cos(panelYaw), sn = Math.sin(panelYaw);
  const start = pool ? [1.12+vary(.09), cy+vary(.32), Math.PI+vary(.22)] :
    survey ? [cx+3.15+vary(.55), cy+vary(.65), Math.PI+vary(marks ? Math.PI : .32)] : [1.055, .05, Math.PI];
  if (headingRad !== undefined) start[2] = headingRad;
  const observerStd = .12;
  const error = normalPair(rng);
  const externalFix = {id: 'survey-report-0', centerM: center.map((v,i) => v+error[i]*observerStd),
    covarianceM2: [[observerStd**2, 0], [0, observerStd**2]]};
  const obstacles = [{x: cx, y: cy, radius: pileRadius}];
  if (pool) {
    for (const edge of [-1.55, 1.55]) {
      obstacles.push({x: edge, y: 0, width: .1, depth: 3.2}, {x: 0, y: edge, width: 3.2, depth: .1});
    }
  }
  const workMarks = (marks ?? [{color:0xec2028, local:markerLocal}]).map(({color,local}) => ({color,local,
    world:[cx+cs*local[0]-sn*local[1],cy+sn*local[0]+cs*local[1],local[2]]}));
  return {workMarks, imageTask:Array.isArray(marks), mode: survey ? 'survey' : 'legacy', pool, seed, center, start, markerLocal, panelYaw, obstacles, externalFix,
    marker:[cx+cs*markerLocal[0]-sn*markerLocal[1],cy+sn*markerLocal[0]+cs*markerLocal[1],markerLocal[2]]};
}

// The local plate sensor measures the accessible work surface on its front side.
// Pile sightings are extracted separately from the bow-camera image.
export function measurements(scene, sensors, timeS) {
  if (scene.imageTask) return {scenarioMode:scene.mode, externalFix:scene.externalFix, pileDiameterM:2*pileRadius, obstacles:[]};
  if (scene.mode === 'legacy') return {scenarioMode:'legacy', obstacles:scene.obstacles, planeX:boardX};
  const [x,y] = sensors.gpsM, [cx,cy] = scene.center;
  const tick = Math.round(timeS * 10), rng = stream(scene.seed ^ Math.imul(tick+1,0x85ebca6b));
  // Keep the plate channel's original seeded draw positions for repeatable replays.
  rng(); rng();
  const [np] = normalPair(rng);
  const cs = Math.cos(scene.panelYaw), sn = Math.sin(scene.panelYaw);
  const front = (x-cx)*cs+(y-cy)*sn-boardX;
  const side = -(x-cx)*sn+(y-cy)*cs-.061;
  const onPanelSide = front > 0 && Math.hypot(front,side) <= .72 && Math.abs(side)<.32;
  const measuredYaw = scene.panelYaw + .002*normalPair(rng)[0];
  const normal = [Math.cos(measuredYaw),Math.sin(measuredYaw),0];
  const plane = onPanelSide ? {normal, distanceM:normal[0]*cx+normal[1]*cy+boardX+.0007*np} : null;
  return {scenarioMode:'survey', externalFix:scene.externalFix, pileDiameterM:2*pileRadius,
    plane, planeX:null, obstacles:[]};
}
