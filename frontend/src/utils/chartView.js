/** Shows every date, with whole labels on both axes. Call once all points are drawn. */
export function showWholeChart(chart, localization) {
  // Fixed edges make the library move the outer dates inwards instead of cutting them off.
  chart.applyOptions({ timeScale: { fixLeftEdge: true, fixRightEdge: true } })
  // Tags follow the newest visible price, but the library only re-labels the axis when the
  // price range changes. Setting the formatter again makes it do so.
  const relabel = () => chart.applyOptions({ localization })
  relabel()
  chart.timeScale().subscribeVisibleLogicalRangeChange(relabel)
  chart.timeScale().fitContent()
}

/**
 * Keeps the chart as wide as its container.
 *
 * @returns {() => void} call to stop, before removing the chart
 */
export function followWidth(chart, container) {
  const ro = new ResizeObserver(() => {
    const width = container.clientWidth
    if (!width || width === chart.options().width) return
    // Keep the same dates in view: all of them, or the ones the user zoomed or panned to
    const range = chart.timeScale().getVisibleLogicalRange()
    chart.applyOptions({ width })
    if (range) chart.timeScale().setVisibleLogicalRange(range)
  })
  ro.observe(container)
  return () => ro.disconnect()
}
