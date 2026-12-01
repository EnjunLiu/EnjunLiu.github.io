import * as T from './vendor/three/build/three.core.min.js';
import {advanceVessel, maxRpm, propellerThrust, stepSeconds, vesselState} from './dynamics.js';
import {applyJoints, createASV, equip, jointLimits} from './vessel.js';
import {createSensors} from './sensors.js';
import {stream} from './scenario.js';

function clippedVector(name, values, limits) {
  if (!Array.isArray(values) || values.length !== limits.length) {
    throw new TypeError(name + ' must be an array of ' + limits.length + ' numbers');
  }
  return limits.map(([min, max], i) => {
    if (!Number.isFinite(values[i])) throw new TypeError(name + ' must contain finite numbers');
    return T.MathUtils.clamp(values[i], min, max);
  });
}

const rpmLimits = [[-maxRpm, maxRpm], [-maxRpm, maxRpm]];
const actuatorFields = new Set(['rpm', 'jointsDeg', 'brushOn']);

function simulationPosition(point) {
  return [point.x, -point.z, point.y];
}

export function createPlant(target, obstacles, approach = false, plantThrustScale = 1, geometry, seed = 0) {
  const [x,y,yaw] = Array.isArray(approach) ? approach : [approach ? 1.055 : .832, .05, Math.PI];
  const boat = {...createASV('01'), state: vesselState(x, -y, yaw)};
  const sensors = createSensors(seed, boat.state);
  const bearing = 2*Math.PI*stream(seed ^ 0x6e44a1)();
  const currentDirection = [Math.cos(bearing), Math.sin(bearing)];
  if (geometry) {
    boat.arm.elbow.position.x = geometry.upperLinkM;
    boat.arm.mount.position.x = geometry.forearmLinkM;
    if (geometry.armMountHeightsM) {
      [boat.arm.yaw.position.y, boat.arm.shoulder.position.y] = geometry.armMountHeightsM;
    }
  }
  equip(boat.arm, geometry?.tool ?? 'brush');
  applyJoints(boat.arm);
  const tip = new T.Vector3();
  const toolDirection = new T.Vector3();
  const toolAttitude = new T.Quaternion();
  let timeS = 0;
  let brushOn = false;

  function syncVessel(dt) {
    const [x, y, z] = boat.state.position;
    const [qx, qy, qz, qw] = boat.state.attitude;
    // Dynamics use forward/left/up. This conversion only poses the rendered model.
    boat.root.position.set(x, z, -y);
    boat.root.quaternion.set(qx, qz, -qy, qw);
    boat.props.forEach((prop, i) => {
      prop.rotation.x += (i ? 1 : -1) * boat.state.rpm[1 - i] * dt * .031;
    });
    if (brushOn) boat.arm.spinning.rotation.x += dt * 45;
  }

  function cleanSurface(dt) {
    if (!brushOn) return;
    boat.arm.tip.getWorldPosition(tip);
    boat.arm.tip.getWorldQuaternion(toolAttitude);
    toolDirection.set(1, 0, 0).applyQuaternion(toolAttitude);
    if (toolDirection.dot(target.normal) <= -.35) target.cleanAt(tip, .012, dt * 3);
  }

  function setActuators(command) {
    if (!command || typeof command !== 'object' || Array.isArray(command)) {
      throw new TypeError('An actuator command object is required');
    }
    const fields = Object.keys(command);
    if (!fields.length || fields.some(key => !actuatorFields.has(key))) {
      throw new TypeError('Expected rpm, jointsDeg, or brushOn');
    }
    // Validate the whole update before applying any channel.
    const rpm = Object.hasOwn(command, 'rpm') ? clippedVector('rpm', command.rpm, rpmLimits) : null;
    const joints = Object.hasOwn(command, 'jointsDeg') ? clippedVector('jointsDeg', command.jointsDeg, jointLimits) : null;
    if (Object.hasOwn(command, 'brushOn') && typeof command.brushOn !== 'boolean') {
      throw new TypeError('brushOn must be a boolean');
    }
    if (rpm) boat.state.command = rpm;
    if (joints) {
      boat.arm.joints = joints;
      applyJoints(boat.arm);
    }
    if (Object.hasOwn(command, 'brushOn')) brushOn = command.brushOn;
    return {...(rpm && {rpm}), ...(joints && {jointsDeg: joints})};
  }

  function getGroundTruth() {
    const state = boat.state;
    boat.arm.tip.getWorldPosition(tip);
    return {
      timeS,
      positionM: [...state.position],
      attitudeXYZW: [...state.attitude],
      bodyVelocityMps: state.velocity.slice(0, 3),
      bodyAngularVelocityRadps: state.velocity.slice(3),
      rpm: [...state.rpm],
      ...(geometry ? {propellerThrustN: propellerThrust(state.rpm, plantThrustScale), tool: boat.arm.tool} : {}),
      jointsDeg: [...boat.arm.joints],
      tipPositionM: simulationPosition(tip),
      targetPositionM: simulationPosition(target.point),
      brushOn,
      cleanedFraction: target.progress(),
    };
  }

  function readSensors() {
    return sensors.read(timeS, boat.arm.joints);
  }

  function step() {
    timeS += stepSeconds;
    advanceVessel(boat.state, stepSeconds, timeS, 0, obstacles, plantThrustScale, geometry?.shaft, currentDirection);
    sensors.advance(boat.state,timeS,stepSeconds);
    syncVessel(stepSeconds);
    cleanSurface(stepSeconds);
  }

  syncVessel(0);
  return {boat, step, setActuators, readSensors, rateSample:sensors.rateSample, getGroundTruth, get timeS() { return timeS; }};
}
