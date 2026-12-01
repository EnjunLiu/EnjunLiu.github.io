import * as T from './vendor/three/build/three.core.min.js';
import {pileRadius, pileTopM} from './scenario.js';

// The Node runner has no WebGL context. Rasterize an RGB view of the painted
// foundation, the work board and the actual boat/arm meshes, with a depth buffer.
// Camera perception receives only the resulting pixels.
export function createPileCamera(layout, boat, width, height, drawMarker = false, rows = null) {
  const station = new T.Group();
  station.position.set(layout.center[0], 0, -layout.center[1]);
  station.rotation.y = layout.panelYaw;
  const pile = new T.Mesh(new T.CylinderGeometry(pileRadius, pileRadius, pileTopM, 128),
                          new T.MeshBasicMaterial({color:0xc8a44f}));
  pile.position.y = pileTopM / 2;
  const board = new T.Mesh(new T.BoxGeometry(.021, .115, .138), new T.MeshBasicMaterial({color:0x555452}));
  board.position.set(.691, .075, -.061);
  station.add(pile, board);
  if (drawMarker) for (const {color,local} of layout.workMarks) {
    const disk = new T.Mesh(new T.CircleGeometry(.012, 64), new T.MeshBasicMaterial({color}));
    const [x,y,z] = local;
    disk.position.set(x, z, -y);
    disk.rotation.y = Math.PI/2;
    station.add(disk);
  }
  station.updateMatrixWorld(true);
  const draw = [];
  for (const root of [station, boat]) {
    root.traverse(mesh => {
      if (!mesh.isMesh) return;
      const positions = mesh.geometry.getAttribute('position');
      const color = mesh.material.color.getHex(T.SRGBColorSpace);
      const indices=mesh.geometry.index?.array ?? Array.from({length:positions.count},(_,i)=>i);
      draw.push({mesh, positions, indices, cameraPoints:Array.from({length:positions.count}, () => new T.Vector3()),
                 rgba:new Uint32Array(Uint8Array.of(color >> 16, color >> 8, color, 255).buffer)[0]});
    });
  }
  const data = new Uint8ClampedArray(width * height * 4);
  const pixels=new Uint32Array(data.buffer);
  const [water,sky]=new Uint32Array(Uint8Array.of(50,98,120,255,156,191,219,255).buffer);
  const depth = new Float32Array(width * height);
  const scan = rows ?? Array.from({length:height}, (_, i) => i);
  const first = new Int32Array(height+1);
  for (let y=0, i=0; y<=height; y++) {
    if (i < scan.length && scan[i] < y) i++;
    first[y] = i;
  }
  const frustum = new T.Frustum(), transform = new T.Matrix4();
  let focal;

  function triangle(a, b, c, rgba) {
    const za = -1/a.z, zb = -1/b.z, zc = -1/c.z;
    const ax = width/2+focal*a.x*za, ay = height/2-focal*a.y*za;
    const bx = width/2+focal*b.x*zb, by = height/2-focal*b.y*zb;
    const cx = width/2+focal*c.x*zc, cy = height/2-focal*c.y*zc;
    const area = (bx-ax)*(cy-ay) - (by-ay)*(cx-ax);
    if (Math.abs(area) < 1e-8) return;
    const xmin = Math.max(0, Math.ceil(Math.min(ax,bx,cx)-.5));
    const xmax = Math.min(width-1, Math.floor(Math.max(ax,bx,cx)-.5));
    const ymin = Math.max(0, Math.ceil(Math.min(ay,by,cy)-.5));
    const ymax = Math.min(height-1, Math.floor(Math.max(ay,by,cy)-.5));
    if (ymin > ymax || xmin > xmax) return;
    let x0 = ax, y0 = ay, x1 = bx, y1 = by, x2 = cx, y2 = cy;
    if (y1 < y0) { [x0,x1] = [x1,x0]; [y0,y1] = [y1,y0]; }
    if (y2 < y1) { [x1,x2] = [x2,x1]; [y1,y2] = [y2,y1]; }
    if (y1 < y0) { [x0,x1] = [x1,x0]; [y0,y1] = [y1,y0]; }
    const slope02 = (x2-x0)/(y2-y0);
    const slope01 = y1 > y0 ? (x1-x0)/(y1-y0) : 0;
    const slope12 = y2 > y1 ? (x2-x1)/(y2-y1) : 0;
    for (let line = first[ymin]; line < first[ymax+1]; line++) {
      const y = scan[line];
      const py = y+.5;
      const edge02 = x0 + (py-y0)*slope02;
      const edge = py < y1 || y2 === y1 ? x0+(py-y0)*slope01 : x1+(py-y1)*slope12;
      // Keep a pixel on either side. The original barycentric test owns edge coverage.
      const left = Math.max(xmin, Math.floor(Math.min(edge02,edge)-.5));
      const right = Math.min(xmax, Math.ceil(Math.max(edge02,edge)-.5));
      for (let x = left; x <= right; x++) {
        const dx = x+.5-ax, dy = y+.5-ay;
        const wb = (dx*(cy-ay)-dy*(cx-ax))/area, wc = ((bx-ax)*dy-(by-ay)*dx)/area;
        if (wb < 0 || wc < 0 || wb+wc > 1) continue;
        const invZ = za + wb*(zb-za) + wc*(zc-za), i = y*width+x;
        if (invZ <= depth[i]) continue;
        depth[i] = invZ;
        pixels[i] = rgba;
      }
    }
  }

  function clippedTriangle(a, b, c, near, rgba) {
    if (Math.max(a.z,b.z,c.z) <= -near) return triangle(a,b,c,rgba);
    if (Math.min(a.z,b.z,c.z) >= -near) return;
    const clipped = [];
    let previous = c;
    for (const vertex of [a,b,c]) {
      if ((previous.z < -near) !== (vertex.z < -near)) {
        clipped.push(previous.clone().lerp(vertex, (-near-previous.z)/(vertex.z-previous.z)));
      }
      if (vertex.z < -near) clipped.push(vertex);
      previous = vertex;
    }
    for (let i=2; i<clipped.length; i++) triangle(clipped[0],clipped[i-1],clipped[i],rgba);
  }

  return function render(camera) {
    focal = height * camera.projectionMatrix.elements[5] / 2;
    const rotation = camera.matrixWorld.elements;
    for (const y of scan) {
      const vertical = rotation[5]*(height/2-y-.5)/focal - rotation[9];
      const color=x=>vertical+rotation[1]*(x+.5-width/2)/focal>0?sky:water;
      const first=color(0),offset=y*width;
      if (first===color(width-1)) pixels.fill(first,offset,offset+width);
      else for (let x=0;x<width;x++) pixels[offset+x]=color(x);
    }
    depth.fill(0);
    frustum.setFromProjectionMatrix(transform.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
    for (const {mesh, positions, indices, cameraPoints, rgba} of draw) {
      if (!mesh.visible || !frustum.intersectsObject(mesh)) continue;
      transform.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
      for (let i=0; i<positions.count; i++) cameraPoints[i].fromBufferAttribute(positions,i).applyMatrix4(transform);
      for (let i=0; i<indices.length; i+=3)
        clippedTriangle(cameraPoints[indices[i]],cameraPoints[indices[i+1]],cameraPoints[indices[i+2]],camera.near,rgba);
    }
    return {data,width,height};
  };
}
