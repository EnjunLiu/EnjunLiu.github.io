// Center of the largest compact red region in a real bow-camera frame (pixel-edge coordinates).
export function redCenter({data, width, height}) {
  const size = width * height;
  const red = new Uint8Array(size);
  let count=0;
  for (let i = 0; i < size; i++) {
    const k = 4 * i, r = data[k], g = data[k + 1], b = data[k + 2];
    if (r >= 145 && g < 100 && b < 108 && r - g > 85 && r - b > 80) {red[i]=1;++count;}
  }
  if (count<8) return null;
  const stack = new Int32Array(count);
  let best = 7, center = null;
  for (let seed=red.indexOf(1);seed>=0;seed=red.indexOf(1,seed+1)) {
    let top = 0, n = 0, sx = 0, sy = 0, xmin = width, ymin = height, xmax = 0, ymax = 0;
    function push(i) {
      if (red[i]) { red[i] = 0; stack[top++] = i; }
    }
    push(seed);
    while (top) {
      const i = stack[--top], x = i % width, y = Math.floor(i / width);
      n++; sx += x; sy += y;
      xmin = Math.min(xmin, x); xmax = Math.max(xmax, x);
      ymin = Math.min(ymin, y); ymax = Math.max(ymax, y);
      if (x > 0) push(i - 1);
      if (x + 1 < width) push(i + 1);
      if (y > 0) push(i - width);
      if (y + 1 < height) push(i + width);
    }
    const w = xmax - xmin + 1, h = ymax - ymin + 1;
    if (n > best && xmin > 0 && ymin > 0 && xmax < width-1 && ymax < height-1 &&
        w/h > .45 && w/h < 2.1 && n/(w*h) > .52) {
      best = n;
      center = [sx / n + .5, sy / n + .5];
    }
  }
  return center;
}
