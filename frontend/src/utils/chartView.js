/**
 * Style for a chart's container. The browser may scroll the page up and down and zoom it there,
 * but not take a sideways swipe, for example on the price axis, as Back or Forward.
 */
export const SWIPES = { touchAction: 'pan-y pinch-zoom' }

/** Whether the user zoomed or panned back, instead of the chart following the newest point. */
function isMoved(chart) {
  const scale = chart.timeScale()
  // 6 is the library's own spacing. Below 0, the newest point is out of view on the right.
  return scale.options().barSpacing !== 6 || scale.scrollPosition() < 0
}

/**
 * Shows every date, unless the user zoomed or panned during the drawing, with whole labels on
 * both axes. Call once all points are drawn.
 */
export function showWholeChart(chart, localization) {
  const keepView = isMoved(chart) // the fixed edges can change it
  // Fixed edges make the library move the outer dates inwards instead of cutting them off.
  chart.applyOptions({ timeScale: { fixLeftEdge: true, fixRightEdge: true } })
  // Tags follow the newest visible price, but the library only re-labels the axis when the
  // price range changes. Setting the formatter again makes it do so.
  const relabel = () => chart.applyOptions({ localization })
  relabel()
  chart.timeScale().subscribeVisibleLogicalRangeChange(relabel)
  if (!keepView) chart.timeScale().fitContent()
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
    // Keep the same dates in view: all of them, or the ones the user zoomed or panned to.
    // Until the edges are fixed, an untouched chart just goes on following the newest point.
    const follows = !chart.timeScale().options().fixLeftEdge && !isMoved(chart)
    const range = chart.timeScale().getVisibleLogicalRange()
    chart.applyOptions({ width })
    if (range && !follows) chart.timeScale().setVisibleLogicalRange(range)
  })
  ro.observe(container)
  return () => ro.disconnect()
}
