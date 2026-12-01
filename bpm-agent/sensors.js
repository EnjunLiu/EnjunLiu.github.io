/** Seeded 30 Hz optical fixes and 400 Hz BMI323 samples on the plant clock (SI). */
import {advanceAttitude, rotate} from './dynamics.js';
import {normalPair, stream} from './scenario.js';

export const sensorChannels={
  gpsM:'external tracking XYZ, m', navigationPositionM:'navigation filter XYZ, m',
  bodyVelocityMps:'body velocity XYZ, m/s', attitude:'IMU orientation quaternion XYZW',
  yawRate:'gyroscope yaw, rad/s', bodyAngularVelocityRadps:'gyroscope XYZ, rad/s',
  specificForceMps2:'accelerometer XYZ, m/s²', imuTimeS:'IMU sample time, s',
  joints:'encoder angles, degrees', tipPositionM:'tracked tip world XYZ, m',
};

export function createSensors(seed, initial) {
  const vision = stream(seed ^ 0x53a4c1), imu = stream(seed ^ 0x791b52);
  let spare;
  function noise() {
    if (spare !== undefined) { const z = spare; spare = undefined; return z; }
    const pair = normalPair(imu);
    spare = pair[1];
    return pair[0];
  }
  const deg = Math.PI/180, gravity = 9.80665;
  const adc = (v, range) => Math.max(-32768, Math.min(32767, Math.round(v*32768/range))) * range/32768;
  function capture(position, time, frame) {
    const [x,y] = normalPair(vision), [z,lag] = normalPair(vision);
    return {position:position.map((v,i)=>v+.001*[x,y,z][i]), time, frame,
            arrival:time+Math.max(0,.033+.005*lag)};
  }
  // The stationary pre-roll provides an already delivered fix at reset.
  let fix = capture(initial.position, -.1, -3), frame = 0, sample = 0, lostUntil = -1;
  let pending = [], gyro, accel, attitude = [...initial.attitude];
  let nav = [...fix.position], speed = [0,0,0];
  function sampleImu(omega, force) {
    // 400 Hz output, 100 Hz single-sided equivalent noise bandwidth.
    gyro = omega.map(v=>adc(v+noise()*.007*deg*10,250*deg));
    accel = force.map(v=>adc(v+noise()*180e-6*gravity*10,2*gravity));
  }
  sampleImu([0,0,0],[0,0,gravity]);
  let previousPosition = initial.position, previousVelocity = [0,0,0], previousOmega = [0,0,0];
  function advance(state, time, dt) {
    const q = state.attitude, omega = state.velocity.slice(3);
    const velocity = rotate(q,...state.velocity.slice(0,3));
    const worldForce = velocity.map((v,i)=>(v-previousVelocity[i])/dt+(i===2 ? gravity : 0));
    const force = rotate([-q[0],-q[1],-q[2],q[3]],...worldForce);
    while ((sample+1)/400 <= time+1e-10) {
      const t = ++sample/400, fraction = (t-time+dt)/dt;
      sampleImu(omega.map((v,i)=>previousOmega[i]+fraction*(v-previousOmega[i])),force);
      attitude = advanceAttitude(attitude,gyro,1/400);
      const a = rotate(attitude,...accel);
      a[2] -= gravity;
      for (let i=0;i<3;i++) {
        nav[i] += speed[i]/400 + a[i]/320000;
        speed[i] += a[i]/400;
      }
    }
    while (frame/30 <= time+1e-10) {
      const t = frame/30;
      if (t >= lostUntil) {
        if (vision() < .01) lostUntil = t+.1+.4*vision();
        else pending.push(capture(state.position.map((v,i)=>previousPosition[i]+(v-previousPosition[i])*(t-time+dt)/dt),t,frame));
      }
      frame++;
    }
    pending = pending.filter(next=>{
      if (next.arrival > time) return true;
      if (next.frame > fix.frame) {
        fix = next;
        for (let i=0;i<3;i++) {
          const innovation = fix.position[i]+speed[i]*(time-fix.time)-nav[i];
          nav[i] += .18*innovation;
          speed[i] += .5*innovation;
        }
      }
      return false;
    });
    previousPosition = state.position; previousVelocity = velocity; previousOmega = omega;
  }
  function bodyVelocity() {
    const [x,y,z,w] = attitude;
    return rotate([-x,-y,-z,w],...speed);
  }
  function rateSample(dt) {
    return {dt,attitude:[...attitude],value:[bodyVelocity()[0],gyro[2]]};
  }
  function read(time, joints) {
    return {gpsM:[...fix.position], navigationPositionM:[...nav], bodyVelocityMps:bodyVelocity(),
      attitude:[...attitude], yawRate:gyro[2], bodyAngularVelocityRadps:[...gyro],
      specificForceMps2:[...accel], imuTimeS:sample/400, joints:joints.map(v=>Math.round(v*4096/360)*360/4096),
      externalTracking:{field:'gpsM',frame:fix.frame, captureTimeS:fix.time, arrivalTimeS:fix.arrival, ageS:time-fix.time,
                        status:time < lostUntil ? 'held' : 'measured'}};
  }
  return {advance,read,rateSample};
}
