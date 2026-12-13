export function blend(fg: string, bg: string, ratio: number): string {
  const parse = (h: string): [number, number, number] => [
    parseInt(h.slice(1, 3), 16),
    parseInt(h.slice(3, 5), 16),
    parseInt(h.slice(5, 7), 16),
  ];
  const [fr, fgN, fb] = parse(fg);
  const [br, bgN, bb] = parse(bg);
  const r = Math.round(fr * ratio + br * (1 - ratio));
  const g = Math.round(fgN * ratio + bgN * (1 - ratio));
  const b = Math.round(fb * ratio + bb * (1 - ratio));
  return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`;
}
