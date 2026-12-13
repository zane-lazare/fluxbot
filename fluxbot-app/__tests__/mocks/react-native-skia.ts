// Mock for @shopify/react-native-skia in Jest
const mockFont = {measureText: () => ({width: 0, height: 0}), getSize: () => 10};

export const matchFont = jest.fn(() => mockFont);
export const Path = 'Path';
export const DashPathEffect = 'DashPathEffect';
export const Line = 'Line';
export const Text = 'Text';
export const Circle = 'Circle';
export const vec = (x: number, y: number) => ({x, y});
export const Skia = {
  Path: {Make: () => ({addPath: jest.fn(), toSVGString: () => ''}), MakeFromSVGString: () => null},
};
