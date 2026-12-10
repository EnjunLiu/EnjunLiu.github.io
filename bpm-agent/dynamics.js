// SI units. World and body use forward/left/up (x, y, z).
// The renderer maps these coordinates to Three.js as (x, z, -y).
export const stepSeconds = 1 / 120;
const sat = (value, limit) => Math.max(-limit, Math.min(limit, value));
const cross = ([x,y,z], [a,b,c]) => [y*c-z*b, z*a-x*c, x*b-y*a];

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

function advanceAttitude(q, omega, dt) {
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

export function advanceFossen(position, attitude, velocity, dt, inertia, linearDrag, quadraticDrag, wrench, currentBody) {
  const angular = velocity.slice(3);
  const linear = velocity.slice(0, 3).map((v, i) => v - currentBody[i]);
  const relativeVelocity = linear.concat(angular);
  const currentRate = cross(currentBody, angular);
  const momentum = relativeVelocity.map((v, i) => inertia[i] * v);
  const linearMomentum = momentum.slice(0, 3);
  const linearCoriolis = cross(angular, linearMomentum);
  const angularCoriolis = cross(angular, momentum.slice(3));
  const addedMoment = cross(linear, linearMomentum);
  const coriolis = linearCoriolis.concat(angularCoriolis.map((v, i) => v + addedMoment[i]));
  const next = velocity.map((v, i) => {
    const rate = (linearDrag[i] + quadraticDrag[i] * Math.abs(relativeVelocity[i])) / inertia[i];
    const acceleration = (wrench[i] - coriolis[i]) / inertia[i] - rate * relativeVelocity[i] + (i < 3 ? currentRate[i] : 0);
    return v + acceleration * (rate === 0 ? dt : -Math.expm1(-rate * dt) / rate);
  });
  const average = velocity.map((v, i) => (v + next[i]) / 2);
  const omega = average.slice(3);
  const middle = advanceAttitude(attitude, omega, dt / 2);
  const worldVelocity = rotate(middle, ...average.slice(0, 3));
  return {position: position.map((x, i) => x + dt * worldVelocity[i]),
    attitude: advanceAttitude(attitude, omega, dt), velocity: next};
}
