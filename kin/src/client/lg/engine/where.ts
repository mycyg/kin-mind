/** Where one is as long as nobody has said it: where the clock of this device belongs, half way up the north. Then the morning is a morning. */
export function nearHere(): { readonly lat: number; readonly lon: number } {
  return { lat: 35, lon: -new Date().getTimezoneOffset() / 4 }
}
