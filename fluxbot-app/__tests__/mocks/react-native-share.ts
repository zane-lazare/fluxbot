const Share = {
  open: jest.fn().mockResolvedValue(undefined),
  shareSingle: jest.fn().mockResolvedValue(undefined),
  isPackageInstalled: jest.fn().mockResolvedValue(true),
};
export default Share;
