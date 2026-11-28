// SI units. World and body use forward/left/up (x, y, z).
// The renderer maps these coordinates to Three.js as (x, z, -y).
export const stepSeconds = 1 / 120;
export const maxRpm = 2200;
const mass = [0.74, 0.74, 0.74, 0.0034, 0.0041, 0.0061];
const damping = [0.83, 1.35, 2.4, 0.027, 0.032, 0.052];
const restoring = [0, 0, 29, 0.19, 0.23, 0];
export const maxThrust = 0.29;
export const propellerOffset = 0.0717;
const sat = (value, limit) => Math.max(-limit, Math.min(limit, value));
const cross = ([x,y,z], [a,b,c]) => [y*c-z*b, z*a-x*c, x*b-y*a];

export function vesselState(x, z, heading = 0) {
  return {
    position: [x, -z, 0],
    attitude: [0, 0, Math.sin(heading / 2), Math.cos(heading / 2)],
    velocity: [0, 0, 0, 0, 0, 0],
    rpm: [0, 0], command: [0, 0], trim: 0,
  };
}

export function rotate(q, x, y, z) {
  const [a, b, c, d] = q;
  const u = 2 * (b * z - c * y);
  const v = 2 * (c * x - a * z);
  const w = 2 * (a * y - b * x);
  return [x + d * u + b * w - c * v, y + d * v + c * u - a * w, z + d * w + a * v - b * u];
}

export function angles([x, y, z, w]) {
  return [
    Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)),
    Math.asin(sat(2 * (w * y - z * x), 1)),
    Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)),
  ];
}

export function advanceAttitude(q, omega, dt) {
  const speed = Math.hypot(...omega);
  const half = speed * dt / 2;
  const scale = speed > 1e-8 ? Math.sin(half) / speed : dt / 2;
  const [x, y, z] = omega.map(value => value * scale);
  const w = Math.cos(half);
  const [a, b, c, d] = q;
  const next = [d*x+a*w+b*z-c*y, d*y-a*z+b*w+c*x, d*z+a*y-b*x+c*w, d*w-a*x-b*y-c*z];
  const norm = Math.hypot(...next);
  return next.map(value => value / norm);
}

export function contactForce(state, obstacles) {
  const [x, y] = state.position;
  const [vx, vy] = rotate(state.attitude, ...state.velocity.slice(0, 3));
  let fx = 0;
  let fy = 0;
  for (const body of obstacles) {
    const dx = x - body.x, dy = y - body.y;
    let nx, ny, clearance;
    if (body.radius) {
      const radius = Math.hypot(dx, dy);
      nx = radius > 1e-6 ? dx / radius : 1;
      ny = radius > 1e-6 ? dy / radius : 0;
      clearance = radius - body.radius;
    } else {
      const sx = Math.abs(dx) - body.width / 2, sy = Math.abs(dy) - body.depth / 2;
      const ax = Math.max(0, sx), ay = Math.max(0, sy);
      const length = Math.hypot(ax, ay);
      clearance = length + Math.min(0, Math.max(sx, sy));
      nx = length > 0 ? Math.sign(dx) * ax / length : sx > sy ? Math.sign(dx) || 1 : 0;
      ny = length > 0 ? Math.sign(dy) * ay / length : sx > sy ? 0 : Math.sign(dy) || 1;
    }
    if (clearance >= 0.125) continue;
    const force = 110 * (0.125 - clearance) - 8 * Math.min(0, vx * nx + vy * ny);
    fx += nx * force;
    fy += ny * force;
  }
  const [a, b, c, d] = state.attitude;
  return rotate([-a, -b, -c, d], fx, fy, 0);
}

export function propellerThrust(rpm, scale = 1) {
  return rpm.map(value => scale * maxThrust * value * Math.abs(value) / (maxRpm ** 2));
}

export function advanceVessel(state, dt, time, tide, obstacles, plantThrustScale, geometry, currentDirection) {
  const [roll, pitch] = angles(state.attitude);
  const [left, right] = state.command;
  const rate = 1 - Math.exp(-dt / 0.15);
  state.rpm[0] += rate * (sat(left, maxRpm) - state.rpm[0]);
  state.rpm[1] += rate * (sat(right, maxRpm) - state.rpm[1]);
  const [thrustL, thrustR] = propellerThrust(state.rpm, plantThrustScale);
  const {shaft_tilt_rad: tilt = 0, propeller_offset_m: lever = propellerOffset,
         propeller_x_m: armX = 0, propeller_z_m: armZ = 0} = geometry ?? {};
  const axisX = Math.cos(tilt), axisZ = Math.sin(tilt);
  const total = thrustL + thrustR, couple = lever * (thrustR - thrustL);
  const contact = contactForce(state, obstacles);
  const phase = time + state.trim;
  const linearMomentum = state.velocity.slice(0, 3).map((value, i) => value * mass[i]);
  const omega = state.velocity.slice(3);
  const angularMomentum = omega.map((value, i) => value * mass[i + 3]);
  const linearCoriolis = cross(omega, linearMomentum);
  const angularCoriolis = cross(omega, angularMomentum);
  const force = [
    axisX * total + contact[0] - linearCoriolis[0],
    contact[1] - linearCoriolis[1],
    contact[2] + restoring[2] * (tide - state.position[2]) + 0.042 * Math.sin(2.2 * phase) - linearCoriolis[2] + axisZ * total,
    -restoring[3] * roll + 0.0052 * Math.sin(1.8 * phase) - angularCoriolis[0] - axisZ * couple,
    -restoring[4] * pitch + 0.0045 * Math.sin(2.5 * phase + 1.2) - angularCoriolis[1] + (armZ * axisX - armX * axisZ) * total,
    axisX * couple - angularCoriolis[2],
  ];
  // Exact damped response over one fixed step with the applied wrench frozen.
  const previous = state.velocity;
  const speed = .02 * Math.exp(-time / 60);
  const [qx,qy,qz,qw] = state.attitude;
  const water = rotate([-qx,-qy,-qz,qw], speed*currentDirection[0], speed*currentDirection[1], 0);
  state.velocity = previous.map((value, i) => {
    const equilibrium = force[i] / damping[i] + (i < 3 ? water[i] : 0);
    return equilibrium + (value - equilibrium) * Math.exp(-damping[i] * dt / mass[i]);
  });
  const average = previous.map((value, i) => (value + state.velocity[i]) / 2);
  const middle = advanceAttitude(state.attitude, average.slice(3), dt / 2);
  const worldVelocity = rotate(middle, ...average.slice(0, 3));
  state.position = state.position.map((value, i) => value + dt * worldVelocity[i]);
  state.attitude = advanceAttitude(state.attitude, average.slice(3), dt);
}
