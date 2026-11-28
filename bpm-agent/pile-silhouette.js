// The cylindrical foundation is painted ochre. Find both outer edges above the
// waterline in RGB; all reported coordinates use pixel edges as the origin.
function edgeRows(height) {
  return Array.from({length:11}, (_, i) => Math.floor(height*(.25+.016*i)));
}

function boardRows(height) {
  return Array.from({length:37}, (_, i) => Math.floor(height*(.28+.012*i)));
}

export function silhouetteRows(height) {
  return [...new Set([...edgeRows(height), ...boardRows(height)])].sort((a,b) => a-b);
}

const isPilePaint = (r,g,b) => r > 38 && r >= .99*g && g-b > 7 && r-b > 16;

export function panelRegion({data, width, height}) {
  const spans = [];
  for (const y of boardRows(height)) {
    let paintEnd = -1, start = -1;
    for (let x=0; x<width; x++) {
      const i=4*(width*y+x), r=data[i], g=data[i+1], b=data[i+2];
      if (isPilePaint(r,g,b)) {
        if (start >= 0 && x-start >= 2 && paintEnd === start-1)
          spans.push([start,x,y]);
        paintEnd = x;
        start = -1;
      } else if (Math.max(r,g,b)-Math.min(r,g,b) < .1*Math.max(r,g,b)) {
        if (start < 0) start = x;
      } else {
        start = -1;
        paintEnd = -1;
      }
    }
  }
  if (spans.length < 2) return null;
  const widest = spans.reduce((a,b) => a[1]-a[0] >= b[1]-b[0] ? a : b);
  const group = spans.filter(([x0,x1]) => x1 > widest[0] && x0 < widest[1]);
  if (group.length < 2) return null;
  return [group.reduce((n,[x0,x1]) => n+(x0+x1)/2,0)/group.length,
          group.reduce((n,r) => n+r[2]+.5,0)/group.length,
          group[group.length-1][2]-group[0][2]+height*.012];
}

export function pileSilhouette({data, width, height}) {
  if (width < 20 || height < 24) return null;
  const rows = [];
  for (const y of edgeRows(height)) {
    let left = width, right = 0, run = 0, paint = 0;
    for (let x = 0; x < width; x++) {
      const k = 4 * (y * width + x);
      const r = data[k], g = data[k + 1], b = data[k + 2];
      if (isPilePaint(r,g,b)) {
        run++;
        if (run >= 3) {
          left = Math.min(left, x - run + 1);
          right = x + 1;
          paint += run === 3 ? 3 : 1;
        }
      } else {
        run = 0;
      }
    }
    if (left < 2 || right > width - 2 || right - left < 10 || paint < .55*(right-left)) continue;
    // An occluder can also end a painted run. On these upper rows both outer
    // boundaries should meet the sky, rather than the dark hull or work board.
    const sky = x => {
      const k = 4 * (y * width + x);
      return data[k + 2] >= data[k] - 4 && data[k + 2] > 75;
    };
    if (sky(left - 2) && sky(right + 1)) rows.push({y:y + .5, left, right});
  }
  if (rows.length < 6) return null;

  // Vertical generators project to straight lines even when the boat rolls.
  // Require both edges to agree across several rows, tolerating small occlusions.
  let best = [];
  for (let i = 0; i < rows.length; i++) {
    for (const b of rows.slice(i + 1)) {
      const a = rows[i], dy = b.y - a.y;
      if (dy < .05 * height) continue;
      const dl = (b.left - a.left) / dy, dr = (b.right - a.right) / dy;
      if (Math.max(Math.abs(dl),Math.abs(dr)) > .8) continue;
      const fit = rows.filter(p => Math.abs(p.left-a.left-dl*(p.y-a.y)) <= 1.75 &&
                                   Math.abs(p.right-a.right-dr*(p.y-a.y)) <= 1.75);
      if (fit.length > best.length) best = fit;
    }
  }
  if (best.length < 6) return null;
  const mean = key => best.reduce((sum, p) => sum + p[key], 0) / best.length;
  // Averaging points on each fitted line gives both tangencies at the same row.
  return [[mean('left'), mean('y')], [mean('right'), mean('y')]];
}
