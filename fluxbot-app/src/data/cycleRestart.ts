// Card swap while powered (firmware 0.20.0+): the unit noticed its card was
// changed during this session and refuses config saves, cycle requests and
// the 0x002A identity read with ATT 0x81 until it has loaded the new card.

export const CARD_SWAP_MESSAGE =
  "The SD card was changed; the device is loading the new card's settings. Reconnect in a minute.";

// GATT ATT error 0x81 (129), the first application code in the contract.
// Native Android format: "Error writing <UUID> status=129" (reads carry the
// same status=129). Kept here rather than with the other ATT helpers in
// FluxbotBLE so the transfer manager can use it without importing the
// native BLE module.
export function isCardSwapReloadError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\bstatus=129\b|\b0x81\b/i.test(msg);
}
