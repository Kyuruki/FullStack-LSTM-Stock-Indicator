const TAG_HEIGHT = 17 // coloured price tag, in pixels
const CLEARANCE  = 14 // closest a plain price can be to the middle of a tag

/**
 * Price axis formatter that leaves out plain prices a coloured price tag would partly cover.
 *
 * @param {() => ISeriesApi[]} getSeries - The chart's series, in the order they were added
 * @returns {(prices: number[]) => string[]} for the chart option localization.tickmarksPriceFormatter
 */
export function clearAxisLabels(getSeries) {
  return (prices) => {
    const series = getSeries()
    // null while a series has nothing in view, for example actual prices when zoomed into the forecast
    const toY = (price) => series.map((s) => s.priceToCoordinate(price)).find((y) => y !== null) ?? null
    const tags = series
      .filter((s) => s.options().lastValueVisible)
      .map((s) => s.lastValueData(false))
      .filter((last) => !last.noData)
      .map((last) => toY(last.price))
      .filter((y) => y !== null)

    // The library keeps the first tag in place and moves a second one off it
    if (tags.length === 2 && Math.abs(tags[1] - tags[0]) < TAG_HEIGHT) {
      tags[1] = tags[0] + (tags[1] <= tags[0] ? -TAG_HEIGHT : TAG_HEIGHT)
    }

    return prices.map((price) => {
      const y = toY(price)
      if (y === null) {
        return series[0].priceFormatter().format(price)
      }
      return tags.some((tag) => Math.abs(tag - y) < CLEARANCE) ? '' : series[0].priceFormatter().format(price)
    })
  }
}
