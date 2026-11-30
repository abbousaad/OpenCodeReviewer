// VAT rates in percent by country. The real rates come from the tax provider's API.
const RATES = { FR: 20, DE: 19, ES: 21, IT: 22, NL: 21, BE: 21, LU: 17 };
const DEFAULT_RATE = 20;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Client for the tax provider. `delayMs` stands in for the network round trip. */
export function createTaxRates({ delayMs = 0 } = {}) {
  return {
    async rateFor(country) {
      await sleep(delayMs);
      return RATES[country] ?? DEFAULT_RATE;
    },
  };
}
