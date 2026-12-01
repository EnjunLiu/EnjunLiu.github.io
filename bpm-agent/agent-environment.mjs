import * as T from './vendor/three/build/three.core.min.js';
import {createPlant} from './plant.js';
import {armGeometry, bowOptics, jointLimits, tools} from './vessel.js';
import * as drive from './dynamics.js';
import * as scenario from './scenario.js';
import {createPileCamera} from './headless-camera.mjs';
import {panelRegion, pileSilhouette, silhouetteRows} from './pile-silhouette.js';
import {redCenter} from './red-marker.js';
import {sensorChannels} from './sensors.js';
const controlTicks=12;
const referenceSpaces=Object.fromEntries([
  ['joint angles (deg)','joints','joints.encoder_deg','joints.command_deg'],
  ['world XYZ (m)','tip.world_m','feature.world_m','tipPositionM','gpsM','navigationPositionM'],
  ['body XYZ (m)','tip.body_m'],['world XY (m)','vessel.world_xy_m'],['world XY direction','vessel.bow_world_xy'],
  ['camera pixels','feature.pixel'],['propeller RPM','propellers.rpm'],['surge and yaw rates','hull.surge_yaw_rate'],
  ['body velocity (m/s)','bodyVelocityMps'],['body angular velocity (rad/s)','bodyAngularVelocityRadps'],
  ['body specific force (m/s²)','specificForceMps2'],['orientation quaternion','attitude'],
].flatMap(([space,...ports])=>ports.map(port=>[port,space])));

export function environment(sceneCamera) {
  let offshore;
  let scene, rim, renderPileFrame, rgb, visualTask;
  const marker = new T.Vector3();
  const markerRadius = .012;
  const normal = new T.Vector3(1, 0, 0);
  const target = {point: marker, normal, progress: () => 0};
  const [width, height] = sceneCamera ? [bowOptics.width, bowOptics.height] : [320, 240];
  const {downRad, mount} = bowOptics;
  const rotation = new T.Quaternion().setFromEuler(new T.Euler(-downRad, -Math.PI / 2, 0, 'YXZ'));
  const camera = new T.PerspectiveCamera(bowOptics.fov, width / height, .005, 820);
  const makeRim = () => Array.from({length: 24}, (_, index) => {
    const angle = 2 * Math.PI * index / 24;
    return marker.clone().add(new T.Vector3(normal.z * markerRadius * Math.sin(angle),
      markerRadius * Math.cos(angle),-normal.x * markerRadius * Math.sin(angle)));
  });
  const ray = new T.Raycaster();
  let plant, minimumClearance, minimumWallClearance, geometry, measureTip;
  function wallClearance() {
    const [x,y] = plant.boat.state.position;
    return 1.5 - Math.max(Math.abs(x),Math.abs(y)) - .125;
  }
  function clearance() {
    const [x,y] = plant.boat.state.position;
    return Math.hypot(x-scene.center[0],y-scene.center[1])-scenario.pileRadius-.125;
  }

  function updateBowCamera() {
    const {root} = plant.boat;
    root.updateMatrixWorld(true);
    camera.position.copy(mount).applyMatrix4(root.matrixWorld);
    camera.quaternion.copy(root.quaternion).multiply(rotation);
    camera.updateMatrixWorld(true);
  }

  function markerPixel() {
    if (camera.position.clone().sub(marker).dot(normal) <= 0) return null;  // One-sided marker.
    const direction = marker.clone().sub(camera.position);
    const range = direction.length();
    if (scene.mode === 'survey' && range > scenario.visualRange) return null;
    const pixelOf = point => {
      const ndc = point.clone().project(camera);
      if (ndc.z < -1 || ndc.z > 1 || Math.abs(ndc.x) >= 1 || Math.abs(ndc.y) >= 1) return null;
      return [(1 + ndc.x) * width / 2, (1 - ndc.y) * height / 2];
    };
    const center = pixelOf(marker);
    if (!center) return null;
    const edge = rim.map(pixelOf);
    if (edge.some(point => !point)) return null;
    // A clipped or sub-resolution disk cannot give a resolved center.
    const twiceArea = edge.reduce((sum, [x, y], i) => {
      const [nx, ny] = edge[(i + 1) % edge.length];
      return sum + x * ny - nx * y;
    }, 0);
    if (Math.abs(twiceArea) < 16) return null;
    // Geometric center visibility uses the actual hull, arm, and brush meshes.
    ray.set(camera.position, direction.normalize());
    ray.near = camera.near / direction.dot(camera.getWorldDirection(new T.Vector3()));
    ray.far = range - 1e-7;
    return ray.intersectObject(plant.boat.root, true).length ? null : center;
  }

  let lastImage, imageTime;
  let viewReady,viewFrame;
  function loadView(factory) {
    return viewReady ??= factory(scene,plant.boat,width,height).then(render=>{
      viewFrame=render;
      if(sceneCamera)renderPileFrame=render;
    }).catch(error=>{
      viewReady=null;
      if(sceneCamera){sceneCamera=null;rgb=true;renderPileFrame=createPileCamera(scene,plant.boat.root,width,height,true);}
      throw error;
    });
  }
  function frame() {
    if (imageTime !== plant.timeS) {
      updateBowCamera();
      renderPileFrame ??= createPileCamera(scene,plant.boat.root,width,height,true);
      lastImage = renderPileFrame(camera, plant.timeS);
      imageTime = plant.timeS;
    }
    return lastImage;
  }

  function observe(channels=false) {
    const image = scene.mode==='survey' || (rgb && !visualTask) ? frame() : null;
    if (!image) updateBowCamera();
    if (viewFrame && (!image || viewFrame!==renderPileFrame)) viewFrame(camera,plant.timeS,false);
    const forearm = geometry?.forearmLinkM ?? armGeometry.forearm;
    const toolLength = tools[plant.boat.arm.tool].length;
    const sensors = plant.readSensors();
    if (measureTip && !visualTask) sensors.tipPositionM = plant.getGroundTruth().tipPositionM;
    const inRange = !visualTask && (scene.mode === 'legacy' || camera.position.distanceTo(marker) <= scenario.visualRange);
    return {
      platform:'vessel-arm', dt: controlTicks * drive.stepSeconds, timeS: plant.timeS,
      ...(channels?{sensorChannels,referenceSpaces}:{}),
      setpoints:{rpm:[...plant.boat.state.command],jointsDeg:[...plant.boat.arm.joints]},
      uncertainty: {'joints.encoder_deg': Array(3).fill(180/4096), 'vessel.world_xy_m': [.002,.002]},
      sensors, ...scenario.measurements(scene, sensors, plant.timeS),
      camera: {model: sceneCamera ? 'webgl-rgb' : rgb ? 'rgb-raster' : 'geometric-marker',
        ...(!visualTask && scene.mode === 'survey' ? {maxRangeM: scenario.visualRange, panelRegionPx: panelRegion(image)} : {}),
        pixel: visualTask ? null : rgb ? (inRange ? redCenter(image) : null) : markerPixel(), width, height,
        pileEdgesPx: scene.mode === 'survey' ? pileSilhouette(image) : null,
        fovDeg: camera.fov, downRad, mountBodyM: [mount.x, -mount.z, mount.y]},
      arm: {...armGeometry, shoulderZ:plant.boat.arm.yaw.position.y+plant.boat.arm.shoulder.position.y,
        ...(geometry ? {upper: geometry.upperLinkM, forearm, tool: plant.boat.arm.tool, toolLength} : {}),
        lower: forearm + toolLength, limits: jointLimits},
      drive: {maxRpm: drive.maxRpm, maxThrust: drive.maxThrust, lever: geometry?.shaft.propeller_offset_m ?? drive.propellerOffset,
        ...(geometry ? {shaft: geometry.shaft, planarMaxThrust: drive.maxThrust*Math.cos(geometry.shaft.shaft_tilt_rad)} : {})},
    };
  }

  function advance(command, traceRates=false) {
    if (command?.brushOn === true) throw new Error('Alignment requires the brush motor off');
    const applied=Object.keys(command).length?plant.setActuators(command):{};
    const rateTrace = [];
    for(let tick=0;tick<controlTicks;tick++) {
      if(traceRates) rateTrace.push(plant.rateSample(drive.stepSeconds));
      plant.step();
      minimumClearance = Math.min(minimumClearance, clearance());
      if (scene.pool) minimumWallClearance = Math.min(minimumWallClearance, wallClearance());
    }
    return traceRates ? {applied,rateTrace} : {applied};
  }

  function evaluate() {
    const {timeS, tipPositionM, targetPositionM, positionM, attitudeXYZW, jointsDeg, propellerThrustN, tool} = plant.getGroundTruth();
    const errorM = Math.hypot(...tipPositionM.map((value, i) => value - targetPositionM[i]));
    return {timeS, tipPositionM, bodyVelocityMps: plant.boat.state.velocity.slice(0,3), yawRate: plant.boat.state.velocity[5], ...(visualTask ? {marks:scene.workMarks.map(({color,world})=>({color,positionM:world}))} : {targetPositionM, errorM}), pileCenterM:scene.center, platformYawRad:scene.panelYaw,
      vesselPositionM: positionM, vesselAttitudeXYZW: attitudeXYZW, jointsDeg,
      ...(scene.pool ? {propellerThrustN, tool,
        wallClearanceM: wallClearance(), minimumWallClearanceM: minimumWallClearance} : {}),
      hullClearanceM:clearance(), minimumHullClearanceM:minimumClearance};
  }

  return async function dispatch(request) {
    if(request.op==='reset' && offshore){await offshore.close?.();offshore=null;}
    if(request.op==='reset' && request.scenario.mode==='offshore'){
      if(request.bowSensor==='control'){
        const [{createOffshorePlant},{offshoreSession}]=await Promise.all([import('./offshore-plant.js'),import('./offshore-sample.js')]);
        const s=request.scenario;
        const config={...s,startPositionM:s.startPositionM??[0,-(s.rangeM??220)]};
        offshore={request:offshoreSession(createOffshorePlant(config),false)};
      }else if(typeof document!=='undefined'){
        const frame=document.createElement('iframe');
        frame.hidden=true;
        frame.src=new URL('./offshore.html?'+new URLSearchParams({...request.scenario,manual:1,view:'bow'}),import.meta.url);
        const loaded=new Promise(resolve=>frame.onload=resolve);
        document.body.append(frame);await loaded;await frame.contentWindow.offshoreReady;
        offshore={request:r=>frame.contentWindow.offshore.dispatch(r),close:()=>frame.remove()};
      }else{
        const {offshoreBrowser}=await import('../host/offshore.mjs');
        offshore=offshoreBrowser(request.scenario);
      }
      return offshore.request({op:'observe'});
    }
    if(offshore){
      if(request.op==='close'){await offshore.close?.();offshore=null;return;}
      return offshore.request(request);
    }
    if (request.op === 'reset') {
      scene = scenario.buildScenario(request.scenario);

      const [mx,my,mz] = scene.marker;
      marker.set(mx,mz,-my);
      normal.set(Math.cos(scene.panelYaw),0,-Math.sin(scene.panelYaw));
      rim = makeRim();
      geometry = request.scenario.plantGeometry;
      measureTip = request.scenario.measureTip;
      plant = createPlant(target, scene.obstacles, scene.start, request.scenario.plantThrustScale, geometry, scene.seed);
      visualTask = Array.isArray(request.scenario.marks);
      rgb = visualTask || request.bowSensor === 'rgb';
      imageTime = undefined;
      viewReady=viewFrame=renderPileFrame=null;
      if (scene.mode==='survey' || rgb) {
        if (sceneCamera) await loadView(sceneCamera);
        else renderPileFrame=createPileCamera(scene,plant.boat.root,width,height,rgb,rgb ? null : silhouetteRows(height));
      }
      minimumClearance = clearance();
      if (scene.pool) minimumWallClearance = wallClearance();
      return observe(true);
    }
    if (!plant) throw new Error('Reset the environment before use');
    if (request.op==='view') {
      await loadView(request.camera);
      updateBowCamera();
      viewFrame(camera,plant.timeS,false);
      return;
    }
    if (request.op === 'image') {
      if (sceneCamera && !renderPileFrame) await loadView(sceneCamera);
      return frame();
    }
    if (request.op === 'observe') return observe(true);
    if (request.op === 'step') {
      const execution = advance(request.command,request.traceRates ?? Boolean(request.command.rpm));
      return {...observe(), ...execution};
    }
    if (request.op === 'evaluate') return evaluate();
    if (request.op === 'replay') {
      const tail = [], positions=[];
      let execution;
      for (const [i, command] of request.commands.entries()) {
        execution=advance(command,request.track && i+1===request.commands.length && Boolean(command?.rpm));
        if (request.track) positions.push(plant.readSensors().navigationPositionM);
        if (i >= request.commands.length-request.tail) tail.push(evaluate());
      }
      return request.track?{positions,sample:{...observe(),...execution}}:{tail};
    }
    throw new Error('Unknown environment operation');
  };
}
