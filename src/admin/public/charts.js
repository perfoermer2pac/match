// Tiny SVG charts, no external libraries.
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const COLORS = ['#3b5bdb', '#2b8a3e', '#e67700', '#c2255c', '#0c8599', '#7048e8'];
  function el(tag, attrs, text) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }
  /** Counts: round the axis up so 4 grid steps are whole numbers. */
  function axisMax(v) {
    if (!(v > 0)) return 4;
    if (!Number.isInteger(v)) return niceMax(v);
    let step = Math.ceil(v / 4);
    if (step > 5) step = niceMax(step);
    return step * 4;
  }
  function niceMax(v) {
    if (v <= 0) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 2, 5, 10]) if (v <= m * p) return m * p;
    return 10 * p;
  }
  function frame(width, height, max, pad) {
    const svg = el('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', role: 'img' });
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + ((height - pad.t - pad.b) * i) / 4;
      svg.appendChild(el('line', { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: '#eef0f3' }));
      const val = max * (1 - i / 4);
      svg.appendChild(el('text', { x: pad.l - 6, y: y + 4, 'text-anchor': 'end' }, Number.isInteger(val) ? val : val.toFixed(max < 1 ? 4 : 1)));
    }
    return svg;
  }
  /** series: [{name, values}] over labels */
  function line(container, labels, series, opts) {
    opts = opts || {};
    const W = 640, H = 220, pad = { l: 44, r: 12, t: 10, b: 26 };
    const max = axisMax(Math.max(0, ...series.flatMap((s) => s.values)));
    const svg = frame(W, H, max, pad);
    const x = (i) => pad.l + ((W - pad.l - pad.r) * i) / Math.max(1, labels.length - 1);
    const y = (v) => H - pad.b - ((H - pad.t - pad.b) * v) / max;
    const step = Math.ceil(labels.length / 6);
    labels.forEach((l, i) => {
      if (i % step === 0 || i === labels.length - 1) svg.appendChild(el('text', { x: x(i), y: H - 8, 'text-anchor': 'middle' }, l.slice(5)));
    });
    series.forEach((s, si) => {
      const d = s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
      svg.appendChild(el('path', { d, fill: 'none', stroke: COLORS[si % COLORS.length], 'stroke-width': 2 }));
      s.values.forEach((v, i) => {
        if (v > 0) {
          const c = el('circle', { cx: x(i), cy: y(v), r: 2.5, fill: COLORS[si % COLORS.length] });
          c.appendChild(el('title', {}, `${labels[i]}: ${v}`));
          svg.appendChild(c);
        }
      });
    });
    container.appendChild(svg);
    if (series.length > 1 || opts.legend) {
      const lg = document.createElement('div');
      lg.className = 'legend';
      series.forEach((s, si) => {
        const span = document.createElement('span');
        const i = document.createElement('i');
        i.style.background = COLORS[si % COLORS.length];
        span.appendChild(i);
        span.appendChild(document.createTextNode(s.name));
        lg.appendChild(span);
      });
      container.appendChild(lg);
    }
  }
  /** bars: [{label, value}] */
  function bars(container, items) {
    const W = 640, H = 220, pad = { l: 44, r: 12, t: 10, b: 26 };
    const max = axisMax(Math.max(0, ...items.map((b) => b.value)));
    const svg = frame(W, H, max, pad);
    const bw = (W - pad.l - pad.r) / items.length;
    items.forEach((b, i) => {
      const h = ((H - pad.t - pad.b) * b.value) / max;
      const r = el('rect', { x: pad.l + i * bw + 3, y: H - pad.b - h, width: Math.max(1, bw - 6), height: h, rx: 3, fill: '#5c7cfa' });
      r.appendChild(el('title', {}, `${b.label}: ${b.value}`));
      svg.appendChild(r);
      svg.appendChild(el('text', { x: pad.l + i * bw + bw / 2, y: H - 8, 'text-anchor': 'middle' }, b.label));
    });
    container.appendChild(svg);
  }
  window.Charts = { line, bars };
})();
