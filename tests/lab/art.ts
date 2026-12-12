const palettes = {
  wave: ['#102260', '#4235bb', '#7b74ff', '#91ffff', '#fcabff', '#6cb4ff'],
  ember: ['#480a33', '#b7304c', '#ff7457', '#ffefa2', '#ffab7c', '#e96892'],
  jade: ['#052f3b', '#006f71', '#20bb9e', '#dbffb8', '#a3fff9', '#5effbf'],
};
export function isModel(value: unknown): value is keyof typeof palettes {
  return typeof value === 'string' && Object.hasOwn(palettes, value);
}
export function draw(model: keyof typeof palettes, seed: number) {
  const [bg, mid, glow, edge, pink, ice] = palettes[model];
  const v = (seed % 1000) / 1000;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 390" preserveAspectRatio="xMidYMid slice"><defs><radialGradient id="g" cx="70%" cy="45%" r="76%"><stop stop-color="${glow}"/><stop offset=".56" stop-color="${mid}"/><stop offset="1" stop-color="${bg}"/></radialGradient><linearGradient id="c"><stop stop-color="${ice}"/><stop offset=".33" stop-color="${pink}"/><stop offset=".62" stop-color="white"/><stop offset="1" stop-color="${edge}"/></linearGradient><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${mid}" stop-opacity=".06"/><stop offset="1" stop-color="${bg}" stop-opacity=".9"/></linearGradient></defs><rect width="800" height="390" fill="url(#g)"/>`;
  for (let i = 0; i < 140; i++)
    s += `<circle cx="${(i * 319 + seed) % 800}" cy="${(i * i * 33 + seed) % 390}" r="${i % 3 === 0 ? 0.9 : 0.55}" fill="white" opacity=".45"/>`;
  for (let j = 0; j < 3; j++) {
    for (let i = 0; i < 68; i++) {
      const f = i / 67,
        phase = v * 6.28 + j * 1.8;
      const y = (x: number) =>
        Math.round(
          126 +
            j * 67 +
            f * 104 +
            Math.cos(phase + f * 3 + x * 0.009) * (66 - f * 13) +
            Math.sin(x * 0.014 + v * 2 + f * 1.8 - j) * 38,
        );
      let path = 'M-10 ' + y(-10);
      for (let x = 0; x < 821; x += 8) path += 'L' + x + ' ' + y(x);
      if (i === 0) s += `<path d="${path}V405H-10Z" fill="url(#fill)"/>`;
      s += `<path d="${path}" stroke="url(#c)" stroke-width="${i === 0 ? 1.6 : 0.82}" opacity="${(0.75 - 0.67 * f).toFixed(2)}" fill="none"/>`;
    }
  }
  return s + '</svg>';
}
