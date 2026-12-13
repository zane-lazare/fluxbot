// Chamber geometry helpers and the app's default chamber.

// The default chamber: a 110 mm PVC collar (about 103.6 mm inside) with
// 100 mm of pipe below the adapter plate, plus about 222 mL of chamber gas
// above the pipe end, which adds about 25 mm of equivalent height. Used only
// until the user sets the default in Settings; a saved value always wins. The
// firmware's own compiled default (5000 mL / 314 cm²) is a different thing.
export const DEFAULT_CHAMBER_DIAMETER_MM = 103.6;
export const DEFAULT_CHAMBER_HEIGHT_MM = 125;

/** Cylinder of inner diameter d and height h (mm) → area cm², volume mL (0.01). */
export function cylinderGeometry(diameterMm: number, heightMm: number): {areaCm2: number; volumeMl: number} {
  const r = diameterMm / 20;
  return {
    areaCm2: Math.round(Math.PI * r * r * 100) / 100,
    volumeMl: Math.round(Math.PI * r * r * (heightMm / 10) * 100) / 100,
  };
}

/** The inverse, for filling the fields from a volume and area (0.1 mm). */
export function cylinderDimensions(volumeMl: number, areaCm2: number): {diameterMm: number; heightMm: number} {
  return {
    diameterMm: Math.round(20 * Math.sqrt(areaCm2 / Math.PI) * 10) / 10,
    heightMm: Math.round((volumeMl / areaCm2) * 10 * 10) / 10,
  };
}
