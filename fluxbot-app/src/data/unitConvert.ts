export function convertTemp(tempC: number, unit: 'C' | 'F'): number {
  return unit === 'F' ? tempC * 9 / 5 + 32 : tempC;
}

export function tempLabel(unit: 'C' | 'F'): string {
  return unit === 'F' ? '°F' : '°C';
}

export function convertPressure(hpa: number, unit: 'hPa' | 'mbar' | 'mmHg'): number {
  if (unit === 'mmHg') return hpa * 0.750062;
  return hpa; // hPa and mbar are numerically identical
}

export function pressureLabel(unit: 'hPa' | 'mbar' | 'mmHg'): string {
  return unit;
}
