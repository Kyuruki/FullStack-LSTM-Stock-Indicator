/**
 * How many decimals to show for a ticker: 2, unless some of its prices are under 1.
 * Then it is enough for four significant digits of the highest price.
 */
export function priceDecimals(prices) {
  const known = prices.filter((price) => Number.isFinite(price) && price > 0)
  if (!known.some((price) => price < 1)) return 2
  const highest = known.reduce((a, b) => Math.max(a, b))
  return Math.min(10, Math.max(2, 3 - Math.floor(Math.log10(highest))))
}

/** The same decimals as a chart series option. */
export const priceFormat = (decimals) => ({ type: 'price', precision: decimals, minMove: 10 ** -decimals })
