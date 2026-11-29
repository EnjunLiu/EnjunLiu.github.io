export async function environment(sceneCamera, onClearance) {
  const [T, {createPlant}, {armGeometry, bowOptics, jointLimits, tools}, drive, scenario,
         {createPileCamera}, {panelRegion, pileSilhouette, silhouetteRows}, {redCenter}, {controlTicks, createTaskPlant}] = await Promise.all([
    import('./vendor/three/build/three.module.min.js'), import('./plant.js'), import('./vessel.js'),
    import('./dynamics.js'), import('./scenario.js'), import('./headless-camera.mjs'), import('./pile-silhouette.js'), import('./red-marker.js'), import('./task-plant.js'),
  ]);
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
  let plant, taskPlant, minimumClearance, minimumWallClearance, geometry, measureTip;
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
  function frame() {
    if (imageTime !== plant.timeS) {
      updateBowCamera();
      lastImage = renderPileFrame(camera, plant.timeS);
      imageTime = plant.timeS;
    }
    return lastImage;
  }

  function observe() {
    let image = null;
    if (rgb || scene.mode === 'survey') image = frame();
    else {
      updateBowCamera();
      renderPileFrame?.preview?.(camera, plant.timeS);
    }
    const forearm = geometry?.forearmLinkM ?? armGeometry.forearm;
    const toolLength = tools[plant.boat.arm.tool].length;
    const sensors = plant.readSensors();
    if (measureTip && !visualTask) sensors.tipPositionM = plant.getGroundTruth().tipPositionM;
    const inRange = !visualTask && (scene.mode === 'legacy' || camera.position.distanceTo(marker) <= scenario.visualRange);
    return {
      dt: controlTicks * drive.stepSeconds, timeS: plant.timeS,
      uncertainty: {'joints.encoder_deg': Array(3).fill(180/4096), 'vessel.world_xy_m': [.002,.002]},
      sensors, ...scenario.measurements(scene, sensors, plant.timeS),
      camera: {model: sceneCamera ? 'webgl-rgb' : rgb ? 'rgb-raster' : 'geometric-marker',
        ...(!visualTask && scene.mode === 'survey' ? {maxRangeM: scenario.visualRange, panelRegionPx: panelRegion(image)} : {}),
        pixel: visualTask ? null : rgb ? (inRange ? redCenter(image) : null) : markerPixel(), width, height,
        pileEdgesPx: scene.mode === 'survey' ? pileSilhouette(image) : null,
        fovDeg: camera.fov, downRad, mountBodyM: [mount.x, -mount.z, mount.y]},
      arm: {...armGeometry, ...(geometry ? {upper: geometry.upperLinkM, forearm, tool: plant.boat.arm.tool, toolLength} : {}),
        lower: forearm + toolLength, limits: jointLimits},
      drive: {maxRpm: drive.maxRpm, maxThrust: drive.maxThrust, lever: geometry?.shaft.propeller_offset_m ?? drive.propellerOffset,
        ...(geometry ? {shaft: geometry.shaft, planarMaxThrust: drive.maxThrust*Math.cos(geometry.shaft.shaft_tilt_rad)} : {})},
    };
  }

  function advance(command) {
    if (command?.brushOn === true) throw new Error('Alignment requires the brush motor off');
    const applied = taskPlant.commit(command);
    const rateTrace = [];
    while (taskPlant.pending) {
      const s = plant.readSensors();
      rateTrace.push({dt: drive.stepSeconds, attitude: s.attitude, sway_mps: s.bodyVelocityMps[1], value: [s.bodyVelocityMps[0], s.yawRate]});
      taskPlant.advance();
      const hull = clearance(), wall = scene.pool ? wallClearance() : Infinity;
      minimumClearance = Math.min(minimumClearance, hull);
      if (scene.pool) minimumWallClearance = Math.min(minimumWallClearance, wall);
      onClearance?.(Math.min(hull, wall));
    }
    return {applied, rateTrace};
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
    if (request.op === 'reset') {
      scene = scenario.buildScenario(request.scenario);

      const [mx,my,mz] = scene.marker;
      marker.set(mx,mz,-my);
      normal.set(Math.cos(scene.panelYaw),0,-Math.sin(scene.panelYaw));
      rim = makeRim();
      geometry = request.scenario.plantGeometry;
      measureTip = request.scenario.measureTip;
      plant = createPlant(target, scene.obstacles, scene.start, request.scenario.plantThrustScale, geometry, scene.seed);
      taskPlant = createTaskPlant(plant);
      visualTask = Array.isArray(request.scenario.marks);
      rgb = visualTask || request.bowSensor === 'rgb';
      imageTime = undefined;
      renderPileFrame = sceneCamera ? await sceneCamera(scene, plant.boat, width, height) : scene.mode === 'survey' || rgb ? createPileCamera(scene, plant.boat.root, width, height, rgb,
        rgb ? null : silhouetteRows(height)) : null;
      minimumClearance = clearance();
      if (scene.pool) minimumWallClearance = wallClearance();
      return observe();
    }
    if (!plant) throw new Error('Reset the environment before use');
    if (request.op === 'image') {
      const {data} = frame();
      if (typeof FileReader !== 'undefined') {
        const reader = new FileReader();
        const encoded = new Promise(resolve => {reader.onload = () => resolve(reader.result.split(',')[1]);});
        reader.readAsDataURL(new Blob([data]));
        return {width, height, rgba:await encoded};
      }
      return {width,height,rgba:Buffer.from(data.buffer,data.byteOffset,data.byteLength).toString('base64')};
    }
    if (request.op === 'observe') return observe();
    if (request.op === 'step') {
      const execution = advance(request.command);
      return {...observe(), ...execution};
    }
    if (request.op === 'evaluate') return evaluate();
    if (request.op === 'replay') {
      const tail = [];
      for (const [i, command] of request.commands.entries()) {
        advance(command);
        if (i >= request.commands.length-request.tail) tail.push(evaluate());
      }
      return {tail};
    }
    throw new Error('Unknown environment operation');
  };
}
