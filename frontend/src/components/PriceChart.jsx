import { useEffect, useRef } from 'react'
import { createChart, ColorType, LineSeries } from 'lightweight-charts'
import { animateChartData } from '../utils/animateChartData'
import { clearAxisLabels } from '../utils/clearAxisLabels'
import { useThemeValue } from '../hooks/useTheme'

const CHART_THEMES = {
  dark: {
    layout: {
      background: { type: ColorType.Solid, color: '#0e0e0e' },
      textColor: '#666666',
    },
    grid: {
      vertLines: { color: 'rgba(255,255,255,0.05)' },
      horzLines: { color: 'rgba(255,255,255,0.05)' },
    },
    rightPriceScale: { borderColor: '#333333' },
    timeScale: { borderColor: '#333333' },
  },
  light: {
    layout: {
      background: { type: ColorType.Solid, color: '#ffffff' },
      textColor: '#888888',
    },
    grid: {
      vertLines: { color: 'rgba(0,0,0,0.06)' },
      horzLines: { color: 'rgba(0,0,0,0.06)' },
    },
    rightPriceScale: { borderColor: '#000000' },
    timeScale: { borderColor: '#000000' },
  },
}

export default function PriceChart({ dates, actual, predicted, animationSpeed = 30 }) {
  const containerRef = useRef(null)
  const chartRef     = useRef(null)
  const theme        = useThemeValue()
  const themeRef     = useRef(theme)
  themeRef.current   = theme

  // Data effect — rebuilds + animates only when data changes
  useEffect(() => {
    if (!containerRef.current || !dates?.length) return

    const localization = { tickmarksPriceFormatter: clearAxisLabels(() => [actualSeries, predSeries]) }
    const chart = createChart(containerRef.current, {
      ...CHART_THEMES[themeRef.current],
      width:  containerRef.current.clientWidth,
      height: 300,
      localization,
    })
    chart.applyOptions({ rightPriceScale: { entireTextOnly: true } })
    chartRef.current = chart

    const actualSeries = chart.addSeries(LineSeries, { color: '#00d4ff', lineWidth: 2, title: 'Actual' })
    const predSeries   = chart.addSeries(LineSeries, { color: '#4a1dff', lineWidth: 2, title: 'Predicted' })

    const toData = (vals) => dates.map((d, i) => ({ time: d, value: vals[i] }))
    const actualData = toData(actual)
    const predData   = toData(predicted)

    let done = 0
    function onSeriesDone() {
      if (++done < 2) return
      // Fixed edges make the library move the outer dates inwards instead of cutting them off.
      chart.applyOptions({ timeScale: { fixLeftEdge: true, fixRightEdge: true } })
      // Tags follow the newest visible price, but the library only re-labels the axis when the
      // price range changes. Setting the formatter again makes it do so.
      const relabel = () => chart.applyOptions({ localization })
      relabel()
      chart.timeScale().subscribeVisibleLogicalRangeChange(relabel)
      chart.timeScale().fitContent()
    }

    const cancelActual = animateChartData(actualSeries, actualData, animationSpeed, onSeriesDone)
    const cancelPred   = animateChartData(predSeries,   predData,   animationSpeed, onSeriesDone)

    const ro = new ResizeObserver(() => {
      const width = containerRef.current?.clientWidth
      if (!width || width === chart.options().width) return
      // Keep the same dates in view: all of them, or the ones the user zoomed or panned to
      const range = chart.timeScale().getVisibleLogicalRange()
      chart.applyOptions({ width })
      if (range) chart.timeScale().setVisibleLogicalRange(range)
    })
    ro.observe(containerRef.current)

    return () => {
      cancelActual()
      cancelPred()
      ro.disconnect()
      chart.remove()
      chartRef.current = null
    }
  }, [dates, actual, predicted, animationSpeed])

  // Theme effect — recolors existing chart, no rebuild, no re-animation
  useEffect(() => {
    chartRef.current?.applyOptions(CHART_THEMES[theme])
  }, [theme])

  return (
    <div style={{ marginBottom: 32 }}>
      <h3 style={{ color: 'var(--text)', fontSize: 14, fontWeight: 600, marginBottom: 12 }}>
        Actual vs Predicted (Test Period)
      </h3>
      <div ref={containerRef} />
    </div>
  )
}
