import {FluxbotBLE} from './FluxbotBLE';

let bleInstance: FluxbotBLE | null = null;

export function getBLE(): FluxbotBLE {
  if (!bleInstance) {
    bleInstance = new FluxbotBLE();
  }
  return bleInstance;
}
