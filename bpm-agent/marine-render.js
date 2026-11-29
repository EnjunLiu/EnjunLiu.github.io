import * as T from './vendor/three/build/three.module.min.js';

// Measured from the original HDR, using the same orientation as the visible sky.
const sunDirection = new T.Vector3();
const sunRight = new T.Vector3();
const sunUp = new T.Vector3();
const airColor = new T.Color(.47, .62, .78);
const waterColor = new T.Color(0x193c62);
const shadowSize = 4096;
const skyFile = './assets/kloofendal-48d-hdr.rgba16f.zlib';

async function loadSky() {
  const embedded = document.getElementById('sky-data')?.textContent;
  const embeddedLighting = document.getElementById('sky-lighting')?.textContent;
  const lighting = embeddedLighting ? JSON.parse(embeddedLighting) : await fetch('./assets/kloofendal-48d-lighting.json').then(response => {
    if (!response.ok) throw new Error('无法读取天空光照数据。');
    return response.json();
  });
  const {width,height,radianceScale,environmentSunCeiling} = lighting;
  const response = await fetch(embedded ? 'data:application/octet-stream;base64,' + embedded : lighting.bytePlanes ?? skyFile);
  if (!response.ok || !response.body) throw new Error('无法读取实拍天空贴图。');
  const buffer = await new Response(response.body.pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
  if (buffer.byteLength !== width * height * 8) throw new Error('实拍天空贴图数据不完整。');
  const raw = new Uint16Array(!embedded && lighting.bytePlanes ? buffer.byteLength/2 : buffer);
  if (!embedded && lighting.bytePlanes) {
    const planes=new Uint8Array(buffer),bytes=new Uint8Array(raw.buffer),pixels=width*height;
    for(let b=0;b<8;b++)for(let i=0;i<pixels;i++)bytes[8*i+b]=planes[b*pixels+i];
  }
  const indirect = new Uint16Array(raw.length);
  const {fromHalfFloat,toHalfFloat} = T.DataUtils;
  for (let y=0;y<height;y++) {
    const below = y < height/2;
    const row = below ? height-1-y : y;
    const cosine = Math.abs(Math.sin(((y+.5)/height-.5)*Math.PI));
    const fresnel = .0204+.9796*(1-cosine)**5;
    for (let x=0;x<width;x++) {
      const src=4*(row*width+x),dst=4*(y*width+x);
      let r=fromHalfFloat(raw[src])*radianceScale;
      let g=fromHalfFloat(raw[src+1])*radianceScale;
      let b=fromHalfFloat(raw[src+2])*radianceScale;
      // The removed solar energy is supplied once, by the shadow-casting sun.
      const keep=Math.min(1,environmentSunCeiling/Math.max(1e-8,.2126*r+.7152*g+.0722*b));
      r*=keep;g*=keep;b*=keep;
      if (below) {
        r=r*fresnel+.010*(1-fresnel);
        g=g*fresnel+.029*(1-fresnel);
        b=b*fresnel+.053*(1-fresnel);
      }
      indirect[dst]=toHalfFloat(r/radianceScale);
      indirect[dst+1]=toHalfFloat(g/radianceScale);
      indirect[dst+2]=toHalfFloat(b/radianceScale);
      indirect[dst+3]=toHalfFloat(1);
    }
  }
  function panorama(data) {
    const map = new T.DataTexture(data,width,height,T.RGBAFormat,T.HalfFloatType);
    map.mapping=T.EquirectangularReflectionMapping;
    map.colorSpace=T.LinearSRGBColorSpace;
    map.wrapS=T.RepeatWrapping;
    map.magFilter=T.LinearFilter;
    map.minFilter=T.LinearMipmapLinearFilter;
    map.generateMipmaps=true;
    map.needsUpdate=true;
    return map;
  }
  return {sky:panorama(raw),indirectSky:panorama(indirect),lighting};
}

// Both the sky dome and the underwater view use the same sky radiance.
const skyGLSL = /* glsl */ `
  uniform sampler2D skyMap;
  uniform sampler2D indirectSkyMap;
  uniform float skyRadianceScale;

  vec2 skyUV(vec3 d) {
    return vec2(atan(d.z,d.x)*.159154943 + .5, asin(clamp(d.y,0.,1.))*.318309886 + .5);
  }

  vec3 skyRadiance(vec3 d) {
    return texture2D(skyMap,skyUV(d)).rgb*skyRadianceScale;
  }

  vec3 skyReflection(vec3 d, float blur) {
    vec3 radiance=texture2D(indirectSkyMap,skyUV(d),.6+1.5*blur).rgb*skyRadianceScale;
    return mix(vec3(.008,.035,.065),radiance,smoothstep(-.06,.035,d.y));
  }
`;

const waveNoiseGLSL = /* glsl */ `
  float noiseHash(vec2 p) {
    vec3 h = fract(vec3(p.xyx) * .1031);
    h += dot(h, h.yzx + 33.33);
    return fract((h.x + h.y) * h.z);
  }

  float seaNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f*f*(3.-2.*f);
    return mix(mix(noiseHash(i), noiseHash(i+vec2(1.,0.)), f.x),
               mix(noiseHash(i+vec2(0.,1.)), noiseHash(i+1.), f.x), f.y);
  }
`;

const waterDetailsGLSL = /* glsl */ `
  uniform vec3 sunDirection;
  uniform vec3 solarIrradiance;
  uniform vec4 boatWakes[1]; // x, z and horizontal velocity

  float wakeFoam(vec2 p) {
    float foam = 0.;
    for (int i=0;i<1;i++) {
      vec4 boat = boatWakes[i];
      float speed = length(boat.zw);
      vec2 delta = p-boat.xy;
      float wakeLength = min(1.1,.13+1.6*speed);
      if (speed < .025 || dot(delta,delta) > wakeLength*wakeLength) continue;
      vec2 heading = boat.zw/speed;
      float along = -dot(delta,heading)-.085;
      float across = abs(dot(delta,vec2(-heading.y,heading.x)));
      float band = (across-.043-.21*along)/(.012+.032*max(along,0.));
      float arms = exp(-band*band)*(.55+.45*sin(54.*along-5.5*oceanTime));
      float propWash = (1.-smoothstep(.010,.035,across))*exp(-4.*max(0.,along));
      float envelope = smoothstep(0.,.055,along)*(1.-smoothstep(.06,wakeLength-.075,along));
      float breaks = smoothstep(.32,.71,seaNoise(p*47.+oceanTime*vec2(.6,-.27)));
      foam = max(foam, (.34*arms+.38*propWash)*breaks*envelope*smoothstep(.025,.25,speed));
    }
    return foam;
  }
`;

const refractionGLSL = /* glsl */ `
  uniform sampler2D submergedColor;
  uniform sampler2D submergedDepth;
  uniform mat4 waterProjection;
  uniform mat4 inverseWaterProjection;

  vec2 screenUV(vec3 point) {
    vec4 clip = waterProjection*vec4(point,1.);
    return clip.xy/clip.w*.5+.5;
  }

  vec4 submergedPoint(vec2 uv, vec3 surface, vec3 up) {
    if (min(min(uv.x,uv.y),1.-max(uv.x,uv.y)) < .002) return vec4(0.);
    float depth = texture2D(submergedDepth,uv).r;
    if (depth > .999998) return vec4(0.);
    vec4 position = inverseWaterProjection*vec4(uv*2.-1.,depth*2.-1.,1.);
    vec3 point = position.xyz/position.w;
    vec3 delta = point-surface;
    float valid = smoothstep(.0015,.014,-delta.z)*(1.-smoothstep(.004,.025,dot(delta,up)));
    return vec4(point,valid);
  }

  vec3 transmittedLight(vec3 surface, vec3 direction, vec3 scatter, vec3 extinction) {
    vec3 eyeSurface = (viewMatrix*vec4(surface,1.)).xyz;
    vec3 ray = mat3(viewMatrix)*direction;
    vec3 up = mat3(viewMatrix)*vec3(0.,1.,0.);
    vec2 uv = screenUV(eyeSurface);
    vec4 hit = submergedPoint(uv,eyeSurface,up);
    if (hit.w == 0.) return scatter;

    float path = length(hit.xyz-eyeSurface);
    vec3 color = texture2D(submergedColor,uv).rgb;
    float distanceAlongRay = (hit.z-eyeSurface.z)/min(ray.z,-.025);
    if (ray.z < -.025 && distanceAlongRay < 10.) {
      vec2 displaced = screenUV(eyeSurface+ray*distanceAlongRay);
      vec4 candidate = submergedPoint(displaced,eyeSurface,up);
      if (candidate.w > 0.) {
        float margin = min(min(displaced.x,displaced.y),1.-max(displaced.x,displaced.y));
        float depthMatch = 1.-smoothstep(.18,.80,abs(candidate.z-hit.z));
        float blend = candidate.w*depthMatch*smoothstep(.002,.045,margin);
        path = mix(path,length(candidate.xyz-eyeSurface),blend);
        color = mix(color,texture2D(submergedColor,displaced).rgb,blend);
      }
    }
    return mix(scatter,color,exp(-extinction*path)*hit.w);
  }
`;

export const wavesGLSL = /* glsl */ `
  uniform float oceanTime;
  ${waveNoiseGLSL}

  vec2 waveDomain(vec2 p) {
    vec2 packet = p*.41 + oceanTime*vec2(-.047,-.019);
    vec2 drift = vec2(seaNoise(packet),seaNoise(packet+vec2(23.3,8.1)))-.5;
    return p+.54*drift;
  }

  // The footprint spans a pixel in the fragment shader or a mesh cell in the vertex shader.
  vec3 waveBand(vec2 p, vec2 dx, vec2 dy, vec2 k, float height, float phase) {
    float phaseStep = max(abs(dot(k,dx)),abs(dot(k,dy)));
    float resolved = exp(-.24*phaseStep*phaseStep)*(1.-smoothstep(1.2,3.1,phaseStep));
    float wavenumber = length(k);
    float frequency = sqrt((9.81*wavenumber + .000074*pow(wavenumber,3.))*tanh(2.12*wavenumber));
    float angle = dot(k,p)-frequency*oceanTime+phase;
    // The skewed crest avoids the repeated round troughs of a plain sine grid.
    float h=sin(angle)+.16*sin(2.*angle);
    float dh=cos(angle)+.32*cos(2.*angle);
    return (height*resolved)*vec3(h,k*dh);
  }

  vec3 swellWaves(vec2 p, vec2 dx, vec2 dy) {
    float exposure = mix(.52,1.,smoothstep(1.,12.,length(p)));
    // Unequal wavelengths and a prevailing wind direction avoid cross-hatched waves.
    return exposure*(waveBand(p,dx,dy,vec2(.81,.34),.017,.4)
                   + waveBand(p,dx,dy,vec2(1.37,.23),.011,2.1)
                   + waveBand(p,dx,dy,vec2(1.73,1.16),.008,4.7)
                   + waveBand(p,dx,dy,vec2(2.86,.74),.007,1.3)
                   + waveBand(p,dx,dy,vec2(3.49,2.58),.0052,5.8)
                   + waveBand(p,dx,dy,vec2(5.48,.91),.0040,3.6)
                   + waveBand(p,dx,dy,vec2(6.57,4.68),.0028,.7)
                   + waveBand(p,dx,dy,vec2(9.27,2.14),.0022,2.8)
                   + waveBand(p,dx,dy,vec2(-1.18,2.76),.0023,4.2));
  }

  vec2 rippleSlope(vec2 p, vec2 dx, vec2 dy) {
    vec2 wind=vec2(.923,.385),crosswind=vec2(-wind.y,wind.x);
    vec2 windCoordinates=vec2(dot(p,wind)*1.8,dot(p,crosswind)*4.3);
    float roughness=.42+.70*seaNoise(windCoordinates-oceanTime*vec2(.21,.04));
    return roughness*(waveBand(p,dx,dy,vec2(14.3,3.6),.0019,1.1).yz
         + waveBand(p,dx,dy,vec2(19.7,11.1),.0015,3.5).yz
         + waveBand(p,dx,dy,vec2(31.9,8.2),.0010,2.3).yz
         + waveBand(p,dx,dy,vec2(41.2,23.8),.00075,4.7).yz
         + waveBand(p,dx,dy,vec2(63.7,9.1),.00048,0.).yz
         + waveBand(p,dx,dy,vec2(81.4,38.3),.00030,5.2).yz
         + waveBand(p,dx,dy,vec2(119.1,22.7),.00019,2.9).yz);
  }
`;

function skyDome(uniforms) {
  const material = new T.ShaderMaterial({
    name:'PhotographicSky',
    side: T.BackSide,
    depthWrite: false,
    uniforms,
    vertexShader: /* glsl */ `
      varying vec3 direction;
      void main() {
        direction = position;
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position,1.);
        gl_Position = clip.xyww;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 direction;
      ${skyGLSL}
      void main() {
        gl_FragColor = vec4(skyRadiance(normalize(direction)),1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const dome = new T.Mesh(new T.SphereGeometry(20, 36, 24), material);
  dome.frustumCulled = false;
  dome.renderOrder = -100;
  return dome;
}

function waterSurface(uniforms, reflection, submerged, piles) {
  const material = new T.ShaderMaterial({
    name:'OceanSurface',
    side: T.DoubleSide,
    forceSinglePass: true,
    lights: true,
    uniforms: {
      ...T.UniformsUtils.clone(T.UniformsLib.lights),
      ...uniforms,
      reflectionMap: {value: reflection.texture},
      reflectionMatrix: {value: new T.Matrix4()},
      submergedColor: {value: submerged.texture},
      submergedDepth: {value: submerged.depthTexture},
      waterProjection: {value: new T.Matrix4()},
      inverseWaterProjection: {value: new T.Matrix4()},
      pileCenters: {value: piles.map(([x,z]) => new T.Vector2(x,z))},
      boatWakes: {value: [new T.Vector4()]},
    },
    vertexShader: /* glsl */ `
      attribute vec2 waveCell;
      varying vec3 surfacePosition;
      #include <common>
      #include <shadowmap_pars_vertex>
      ${wavesGLSL}
      void main() {
        vec4 worldPosition = modelMatrix*vec4(position,1.);
        float horizontalRange = length(worldPosition.xz-cameraPosition.xz);
        vec2 wavePoint = waveDomain(worldPosition.xz);
        vec2 dx = vec2(1.15*waveCell.x,0.);
        vec2 dy = vec2(0.,1.15*waveCell.y);
        worldPosition.y += swellWaves(wavePoint,dx,dy).x*(1.-smoothstep(7.,26.,horizontalRange));
        surfacePosition = worldPosition.xyz;
        vec3 transformedNormal = normalize(mat3(viewMatrix)*vec3(0.,1.,0.));
        #include <shadowmap_vertex>
        gl_Position = projectionMatrix*viewMatrix*worldPosition;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 surfacePosition;
      uniform sampler2D reflectionMap;
      uniform mat4 reflectionMatrix;
      uniform float turbidity;
      uniform float waterLevel;
      uniform bool receiveShadow;
      uniform vec2 pileCenters[1];
      #include <common>
      #include <packing>
      #include <shadowmap_pars_fragment>
      #include <shadowmask_pars_fragment>
      ${skyGLSL}
      ${wavesGLSL}
      ${waterDetailsGLSL}
      ${refractionGLSL}

      void main() {
        vec2 p = surfacePosition.xz;
        vec3 toEye = cameraPosition-surfacePosition;
        float range = length(toEye);
        vec3 v = normalize(toEye);
        vec2 wavePoint = waveDomain(p);
        vec2 dx = dFdx(wavePoint), dy = dFdy(wavePoint);
        float pixelSpan = max(length(dx),length(dy));
        vec3 swell = swellWaves(wavePoint,dx,dy);
        vec2 slope = swell.yz + rippleSlope(wavePoint,dx,dy);
        vec3 n = normalize(vec3(-slope.x,1.,-slope.y));
        vec3 color;

        if (cameraPosition.y <= waterLevel) {
          vec3 above = refract(-v,-n,1.333);
          float light = exp(-(waterLevel-cameraPosition.y)*mix(.36,1.45,turbidity));
          color = vec3(.019,.070,.142);
          if (dot(above,above) > .01) {
            float edge = smoothstep(0.,.12,above.y);
            color = mix(color,skyRadiance(normalize(above)),light*(.23+.65*edge));
          }
        } else {
          float sunVisible = getShadowMask();
          float cosView = clamp(dot(n,v),0.,1.);
          float fresnel = .0204 + .9796*pow(1.-cosView,5.);
          vec3 reflectedRay = reflect(-v,n);
          vec3 shifted = surfacePosition + vec3(n.x,0.,n.z)*min(.62, .10+.14*range);
          vec4 projected = reflectionMatrix*vec4(shifted,1.);
          vec2 uv = projected.xy/max(.001,projected.w)*.5+.5;
          float frameEdge = min(min(uv.x,uv.y),1.-max(uv.x,uv.y));
          float blur = max(smoothstep(4.,55.,range),smoothstep(.018,.20,pixelSpan));
          // The capture contains objects against transparent black. The photographed
          // sky is sampled with the actual wave normal, not a flat mirrored camera.
          vec4 reflectedScene = texture2D(reflectionMap,clamp(uv,0.,1.),1.8*blur);
          float reflectionWeight=reflectedScene.a*smoothstep(.0,.065,frameEdge);
          vec3 objectRadiance=reflectedScene.rgb/max(.001,reflectedScene.a);
          vec3 reflectedSky=skyReflection(reflectedRay,blur);
          vec3 reflection=mix(reflectedSky,objectRadiance,reflectionWeight);
          float distanceHaze = smoothstep(80.,620.,range);

          vec3 scatter = mix(vec3(.008,.035,.065),vec3(.020,.057,.092),turbidity);
          scatter *= mix(.60,1.,sunVisible);
          vec3 extinction = mix(vec3(.82,.37,.23),vec3(2.3,1.6,1.2),turbidity);
          vec3 transmission = scatter;
          float refractionWeight = smoothstep(.09,.30,v.y)*(1.-smoothstep(4.,14.,range));
          if (refractionWeight > 0.) {
            vec3 broadNormal = normalize(vec3(-.52*swell.y,1.,-.52*swell.z));
            vec3 refractedRay = refract(-v,broadNormal,1./1.333);
            vec3 refracted = transmittedLight(surfacePosition,refractedRay,scatter,extinction);
            transmission = mix(scatter,refracted,refractionWeight);
          }
          vec3 halfVector=normalize(v+sunDirection);
          float halfAngle=max(0.,dot(n,halfVector));
          float normalLight=max(0.,dot(n,sunDirection));
          vec3 normalDx=dFdx(n),normalDy=dFdy(n);
          float variance=max(dot(normalDx,normalDx),dot(normalDy,normalDy));
          float alphaSquared=clamp(.00016+.35*variance+.003*blur,.00016,.025);
          float denominator=halfAngle*halfAngle*(alphaSquared-1.)+1.;
          float distribution=alphaSquared/(3.14159265*denominator*denominator);
          float viewMask=2.*cosView/max(.001,cosView+sqrt(alphaSquared+(1.-alphaSquared)*cosView*cosView));
          float lightMask=2.*normalLight/max(.001,normalLight+sqrt(alphaSquared+(1.-alphaSquared)*normalLight*normalLight));
          float solarFresnel=.0204+.9796*pow(1.-max(0.,dot(v,halfVector)),5.);
          vec3 glint=solarIrradiance*solarFresnel*distribution*viewMask*lightMask/max(.004,4.*cosView);
          glint*=sunVisible*(1.-distanceHaze);

          vec2 pileDelta=p-pileCenters[0];
          float pileDistance=length(pileDelta),pileEdge=pileDistance-.68;
          vec2 outward=pileDelta/max(.001,pileDistance);
          float windward=smoothstep(-.28,.68,dot(outward,vec2(-.923,-.385)));
          vec2 foamUV=p*vec2(28.,35.)+vec2(-.30,-.11)*oceanTime;
          float froth=seaNoise(foamUV+2.*seaNoise(p*8.-oceanTime*.13));
          float fragments=smoothstep(.46,.76,froth);
          float push=.014+.025*(.5+.5*sin(oceanTime*1.9+dot(p,vec2(3.2,1.4))));
          float wash=exp(-pow((pileEdge-push)/.036,2.));
          float foam=wash*fragments*windward*smoothstep(-.01,.018,swell.x)*.70;
          // Sparse trails follow the lee flow; there is no uniform white ring.
          vec2 lee=vec2(dot(pileDelta,vec2(.923,.385)),dot(pileDelta,vec2(-.385,.923)));
          float tail=smoothstep(.68,.78,lee.x)*(1.-smoothstep(.82,1.14,lee.x));
          tail*=exp(-pow((abs(lee.y)-.22)/.11,2.));
          foam=max(foam,tail*fragments*.13);
          if (range < 12.) foam = max(foam,wakeFoam(p));
          foam *= (1.-smoothstep(9.,28.,range))*(1.-smoothstep(.02,.10,pixelSpan));

          color = mix(transmission,reflection,fresnel) + glint;
          color = mix(color,vec3(.66,.75,.73)*mix(.62,1.,sunVisible),foam);
          if (distanceHaze > 0.) {
            vec3 horizon = skyRadiance(normalize(vec3(-v.x,.01,-v.z)));
            color = mix(color,horizon,distanceHaze*.94);
          }
        }
        gl_FragColor = vec4(color,1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });

  const segments = 192;
  const step = 2 / segments;
  const geometry = new T.PlaneGeometry(2, 2, segments, segments);
  geometry.rotateX(-Math.PI / 2);
  const positions = geometry.attributes.position;
  // Dense close to the camera, with progressively wider cells out to the horizon.
  const spread = value => 3.8 * value + 700 * value ** 9;
  const cellWidth = value => .5 * (spread(Math.min(1,value+step)) - spread(Math.max(-1,value-step)));
  const cells = new Float32Array(2*positions.count);
  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i), z = positions.getZ(i);
    cells[2*i] = cellWidth(x);
    cells[2*i+1] = cellWidth(z);
    positions.setXYZ(i,spread(x),0,spread(z));
  }
  geometry.setAttribute('waveCell',new T.BufferAttribute(cells,2));
  const surface = new T.Mesh(geometry, material);
  surface.frustumCulled = false;
  surface.receiveShadow = true;
  surface.renderOrder = 3;
  return surface;
}

export async function createMarineEnvironment(scene, renderer, piles) {
  const {sky,indirectSky,lighting} = await loadSky();
  sunDirection.fromArray(lighting.sunDirection).normalize();
  sunRight.set(sunDirection.z,0,-sunDirection.x).normalize();
  sunUp.crossVectors(sunDirection,sunRight);
  const hdrTargets = renderer.extensions.has('EXT_color_buffer_float');
  if (hdrTargets) {
    const filter = new T.PMREMGenerator(renderer);
    scene.environment = filter.fromEquirectangular(indirectSky).texture;
    scene.environmentIntensity = lighting.radianceScale;
    filter.dispose();
  }
  const uniforms = {
    skyMap: {value: sky},
    indirectSkyMap: {value: indirectSky},
    skyRadianceScale: {value: lighting.radianceScale},
    sunDirection: {value: sunDirection},
    solarIrradiance: {value: new T.Vector3(...lighting.sunIrradiance)},
    oceanTime: {value: 0},
    turbidity: {value: .27},
    waterLevel: {value: 0},
  };
  const type = hdrTargets ? T.HalfFloatType : T.UnsignedByteType;
  const reflectionOptions = {type, generateMipmaps: true, minFilter: T.LinearMipmapLinearFilter};
  const reflection = new T.WebGLRenderTarget(1, 1, reflectionOptions);
  const bowReflection = new T.WebGLRenderTarget(1, 1, reflectionOptions);
  const submerged = new T.WebGLRenderTarget(1, 1, {type, depthTexture: new T.DepthTexture(1,1)});
  const bowSubmerged = new T.WebGLRenderTarget(1, 1, {type, depthTexture: new T.DepthTexture(1,1)});
  const mirror = new T.PerspectiveCamera();
  const reflectClip = new T.Plane(new T.Vector3(0,1,0));
  const reflectPlanes = [reflectClip];
  const submergedClip = new T.Plane(new T.Vector3(0,-1,0));
  const submergedPlanes = [submergedClip];
  const mirrorAim = new T.Vector3();
  const dome = skyDome(uniforms);
  const sea = waterSurface(uniforms, reflection, submerged, piles);
  const seaUniforms = sea.material.uniforms;
  const fill = new T.HemisphereLight(0xd9e8ff,0x24384c,hdrTargets ? 0 : 1.10);
  const energy = Math.max(...lighting.sunIrradiance);
  const sun = new T.DirectionalLight(new T.Color(...lighting.sunIrradiance.map(value => value/energy)),energy);
  sun.castShadow = true;
  sun.shadow.mapSize.set(shadowSize, shadowSize);
  sun.shadow.camera.near = .5;
  sun.shadow.camera.far = 70;
  sun.shadow.normalBias = .0003;
  sun.shadow.bias = -.000012;
  sun.shadow.radius = 2;
  sun.shadow.intensity = 1;
  scene.add(dome, sea, fill, sun, sun.target);
  scene.fog = new T.FogExp2(airColor, .003);
  let shadowExtent = 0;

  function setView(camera) {
    const tide = uniforms.waterLevel.value;
    dome.position.copy(camera.position);
    sea.position.set(camera.position.x,tide,camera.position.z);
    const underwater = camera.position.y <= tide;
    dome.visible = !underwater;
    scene.background = underwater ? waterColor : airColor;
    scene.fog.color.copy(scene.background);
    scene.fog.density = underwater ? .115 + .53*uniforms.turbidity.value : .003;
  }

  return {
    setView,
    setWake(index, position, velocity) {
      seaUniforms.boatWakes.value[index].set(position.x,position.z,velocity.x,velocity.z);
    },
    lightSeabed(material) {
      material.onBeforeCompile = shader => {
        shader.uniforms.oceanTime = uniforms.oceanTime;
        shader.uniforms.waterLevel = uniforms.waterLevel;
        shader.uniforms.turbidity = uniforms.turbidity;
        shader.vertexShader = 'varying vec3 bedPoint;\n' + shader.vertexShader.replace(
          '#include <worldpos_vertex>',
          '#include <worldpos_vertex>\nbedPoint = (modelMatrix * vec4(transformed,1.)).xyz;',
        );
        shader.fragmentShader = `
          varying vec3 bedPoint;
          uniform float oceanTime;
          uniform float waterLevel;
          uniform float turbidity;
        ` + shader.fragmentShader.replace('#include <opaque_fragment>', /* glsl */ `
          float bedDepth = max(0., waterLevel-bedPoint.y);
          vec2 bedUV = bedPoint.xz*5.;
          float crestA = sin(bedUV.x+bedUV.y*.64+sin(bedUV.y*.9+oceanTime*.72)-oceanTime*.58);
          float crestB = sin(bedUV.y-bedUV.x*.67+sin(bedUV.x*.84-oceanTime*.61)+oceanTime*.47);
          float caustic = pow(max(0.,1.-abs(crestA+crestB)),6.);
          float sunlight = exp(-bedDepth*mix(.39,1.60,turbidity));
          outgoingLight *= mix(vec3(.37,.57,.81),vec3(.87,.96,1.),sunlight);
          outgoingLight += reflectedLight.directDiffuse*caustic*sunlight*.40;
          #include <opaque_fragment>
        `);
      };
    },
    resize(width, height, bowWidth = width, bowHeight = height) {
      const views = [[width, height, reflection, submerged], [bowWidth, bowHeight, bowReflection, bowSubmerged]];
      for (const [w, h, reflected, refracted] of views) {
        const longest = Math.max(w, h, 1);
        const reflectionScale = Math.min(.75, 1280 / longest);
        const refractionScale = Math.min(.60, 900 / longest);
        reflected.setSize(Math.max(1, Math.round(w * reflectionScale)), Math.max(1, Math.round(h * reflectionScale)));
        refracted.setSize(Math.max(1, Math.round(w * refractionScale)), Math.max(1, Math.round(h * refractionScale)));
      }
    },
    update(camera, focus, time, tide, turbidity) {
      uniforms.oceanTime.value = time;
      uniforms.turbidity.value = turbidity;
      uniforms.waterLevel.value = tide;
      setView(camera);

      const distance = camera.position.distanceTo(focus);
      const extent = distance < 4 ? 1.6 : distance < 16 ? 10 : 36;
      if (extent !== shadowExtent) {
        shadowExtent = extent;
        const lens = sun.shadow.camera;
        lens.left = lens.bottom = -extent;
        lens.right = lens.top = extent;
        lens.updateProjectionMatrix();
      }
      const texel = 2*extent/shadowSize;
      sun.target.position.copy(focus);
      for (const axis of [sunRight,sunUp]) {
        const value = focus.dot(axis);
        sun.target.position.addScaledVector(axis,Math.round(value/texel)*texel-value);
      }
      sun.position.copy(sun.target.position).addScaledVector(sunDirection,34);
    },
    captureWater(renderer, camera, onboard = false) {
      const tide = uniforms.waterLevel.value;
      if (camera.position.y <= tide) return;

      mirror.position.copy(camera.position);
      mirror.position.y = 2*tide-camera.position.y;
      mirror.up.set(0,1,0).applyQuaternion(camera.quaternion);
      mirror.up.y *= -1;
      camera.getWorldDirection(mirrorAim);
      mirrorAim.y *= -1;
      mirror.lookAt(mirrorAim.add(mirror.position));
      mirror.projectionMatrix.copy(camera.projectionMatrix);
      mirror.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
      mirror.updateMatrixWorld();
      seaUniforms.reflectionMatrix.value.multiplyMatrices(mirror.projectionMatrix,mirror.matrixWorldInverse);
      const reflected = onboard ? bowReflection : reflection;
      const refracted = onboard ? bowSubmerged : submerged;
      seaUniforms.reflectionMap.value = reflected.texture;
      seaUniforms.submergedColor.value = refracted.texture;
      seaUniforms.submergedDepth.value = refracted.depthTexture;
      seaUniforms.waterProjection.value.copy(camera.projectionMatrix);
      seaUniforms.inverseWaterProjection.value.copy(camera.projectionMatrixInverse);

      const target = renderer.getRenderTarget();
      const clipping = renderer.clippingPlanes;
      const shadowUpdate = renderer.shadowMap.autoUpdate;
      const layers = camera.layers.mask;
      const background = scene.background;
      const clearColor = renderer.getClearColor(new T.Color());
      const clearAlpha = renderer.getClearAlpha();
      reflectClip.constant = -tide + .004;
      submergedClip.constant = tide + .035;
      sea.visible = false;
      dome.visible = false;
      renderer.shadowMap.autoUpdate = false;
      try {
        scene.background = null;
        renderer.setClearColor(0x000000,0);
        renderer.clippingPlanes = reflectPlanes;
        renderer.setRenderTarget(reflected);
        renderer.render(scene,mirror);

        scene.background = background;
        renderer.setClearColor(clearColor,clearAlpha);
        camera.layers.disable(1);
        renderer.clippingPlanes = submergedPlanes;
        renderer.setRenderTarget(refracted);
        renderer.render(scene,camera);
      } finally {
        camera.layers.mask = layers;
        renderer.setRenderTarget(target);
        renderer.clippingPlanes = clipping;
        renderer.shadowMap.autoUpdate = shadowUpdate;
        scene.background = background;
        renderer.setClearColor(clearColor,clearAlpha);
        dome.position.copy(camera.position);
        dome.visible = true;
        sea.visible = true;
      }
    },
  };
}
