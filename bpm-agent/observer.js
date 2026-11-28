import {PerspectiveCamera, Vector3} from './vendor/three/build/three.module.min.js';

export function attachObserver({boat, readout, canvas, draw, resize}) {
  const output = document.querySelector('#scene');
  const context = output.getContext('2d');
  document.querySelector('#bow').replaceChildren(readout);

  const camera = new PerspectiveCamera(44, 1, .005, 820);
  const pan = new Vector3();
  const focus = new Vector3();
  const home = {yaw: .92, pitch: .46, distance: 1.15};
  let {yaw, pitch, distance} = home;
  let time = 0, frame = 0;

  function redraw() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const w = Math.max(1, Math.round(output.clientWidth));
      const h = Math.max(1, Math.round(output.clientHeight));
      if (w !== output.width || h !== output.height) {
        output.width = w;
        output.height = h;
        resize(w, h);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      }
      focus.copy(boat.root.position).add(pan);
      camera.position.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch),
                          Math.cos(yaw) * Math.cos(pitch)).multiplyScalar(distance).add(focus);
      camera.lookAt(focus);
      draw(camera, time, false, w, h);
      context.drawImage(canvas, 0, canvas.height - h, w, h, 0, 0, w, h);
    });
  }

  function changeView(dx, dy, translate) {
    if (translate) {
      const scale = distance / output.clientHeight;
      pan.x += (-dx * Math.cos(yaw) - dy * Math.sin(yaw)) * scale;
      pan.z += (dx * Math.sin(yaw) - dy * Math.cos(yaw)) * scale;
    } else {
      yaw -= dx * .008;
      pitch = Math.max(.03, Math.min(1.48, pitch + dy * .008));
    }
    redraw();
  }
  function zoom(delta) {
    distance = Math.max(.18, Math.min(60, distance * Math.exp(delta * .001)));
    redraw();
  }
  let drag;
  output.onpointerdown = event => {
    output.focus();
    output.setPointerCapture(event.pointerId);
    drag = {x: event.clientX, y: event.clientY, pan: event.button === 2 || event.shiftKey};
  };
  output.onpointermove = event => {
    if (!drag) return;
    changeView(event.clientX - drag.x, event.clientY - drag.y, drag.pan);
    drag.x = event.clientX;
    drag.y = event.clientY;
  };
  output.onlostpointercapture = () => { drag = null; };
  output.oncontextmenu = event => event.preventDefault();
  output.addEventListener('wheel', event => {
    event.preventDefault();
    zoom(event.deltaY);
  }, {passive: false});
  output.onkeydown = event => {
    const movement = {ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10]};
    if (movement[event.key]) {
      event.preventDefault();
      changeView(...movement[event.key], event.shiftKey);
    } else if (event.key === '+' || event.key === '=') zoom(-100);
    else if (event.key === '-') zoom(100);
  };
  document.querySelector('#home-view').onclick = () => {
    pan.set(0, 0, 0);
    ({yaw, pitch, distance} = home);
    redraw();
  };
  new ResizeObserver(redraw).observe(output);
  return seconds => {
    time = seconds;
    document.querySelector('#clock').textContent = seconds.toFixed(1) + ' s';
    redraw();
  };
}
