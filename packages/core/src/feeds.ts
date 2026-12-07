/**
 * Pyth price feed ids (from Hermes /v2/price_feeds).
 * Market hours: FX closes Fri 17:00 - Sun 17:00 ET; rates trade 02:30-17:00 ET on weekdays;
 * crypto trades 24/7. Chain windows must not cross a closed market.
 */
export const PYTH_FEEDS = {
  "FX.USDXY": "0x710afe0041a07156bfd71971160c78a326bf8121403e0d4e140d06bea0353b7f",
  "InterestRate.US2Y": "0x7d01ec0cb9d38918cd497f97b24cb6cea5552993f5da05863886e6a2d33ee0aa",
  "Metal.XAU/USD": "0x765d2ba906dbc32ca17cc11f5310a89e9ee1f6420508c63861f2f8ba4ee34bb2",
  "Crypto.BTC/USD": "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  "Crypto.ETH/USD": "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  "Crypto.SOL/USD": "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  "FX.USD/JPY": "0xef2c98c804ba503c6a707e38be4dfbb16683775f195b091252bf24693042fd52",
  "FX.EUR/USD": "0xa995d00bb36a63cef7fd2c287dc105fc8f3d93779f062f09551b0af3e81ec30b",
} as const;

/**
 * Feeds the project's Pyth key can read (checked 2026-12-05). US 2Y/10Y and the dollar
 * index are NOT entitled on this key: chains that use them cannot be resolved from Pyth.
 */
export const ENTITLED_FEEDS: readonly PythSymbol[] = [
  "Crypto.BTC/USD",
  "Crypto.ETH/USD",
  "Crypto.SOL/USD",
  "Metal.XAU/USD",
  "FX.USD/JPY",
  "FX.EUR/USD",
];

export type PythSymbol = keyof typeof PYTH_FEEDS;
