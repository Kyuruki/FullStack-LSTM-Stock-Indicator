import { useEffect, useRef } from 'react'
import { createChart, ColorType, LineSeries } from 'lightweight-charts'
import { animateChartData } from '../utils/animateChartData'
import { clearAxisLabels } from '../utils/clearAxisLabels'
import { followWidth, showWholeChart, SWIPES } from '../utils/chartView'
import { priceFormat } from '../utils/priceDecimals'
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

// Cyan is too faint on white and deep violet too faint on black, so each theme has its own pair.
const LINE_COLORS = {
  dark:  { actual: '#00d4ff', predicted: '#b39dff' },
  light: { actual: '#007a99', predicted: '#4a1dff' },
}

export default function PriceChart({ dates, actual, predicted, decimals = 2, animationSpeed = 30 }) {
  const containerRef = useRef(null)
  const chartRef     = useRef(null)
  const theme        = useThemeValue()
  const themeRef     = useRef(theme)
  const seriesRef    = useRef(null)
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
      handleScroll: { vertTouchDrag: false }, // a finger moving up or down scrolls the page
    })
    chart.applyOptions({ rightPriceScale: { entireTextOnly: true } })
    chartRef.current = chart

    const actualSeries = chart.addSeries(LineSeries, { color: LINE_COLORS[themeRef.current].actual, lineWidth: 2, title: 'Actual', priceFormat: priceFormat(decimals) })
    const predSeries   = chart.addSeries(LineSeries, { color: LINE_COLORS[themeRef.current].predicted, lineWidth: 2, title: 'Predicted', priceFormat: priceFormat(decimals) })

    seriesRef.current = { actual: actualSeries, predicted: predSeries }

    const toData = (vals) => dates.map((d, i) => ({ time: d, value: vals[i] }))
    const actualData = toData(actual)
    const predData   = toData(predicted)

    let done = 0
    function onSeriesDone() {
      if (++done === 2) showWholeChart(chart, localization)
    }

    const cancelActual = animateChartData(actualSeries, actualData, animationSpeed, onSeriesDone)
    const cancelPred   = animateChartData(predSeries,   predData,   animationSpeed, onSeriesDone)

    const stopFollowing = followWidth(chart, containerRef.current)

    return () => {
      cancelActual()
      cancelPred()
      stopFollowing()
      chart.remove()
      chartRef.current = null
      seriesRef.current = null
    }
  }, [dates, actual, predicted, decimals, animationSpeed])

  // Theme effect — recolors existing chart, no rebuild, no re-animation
  useEffect(() => {
    chartRef.current?.applyOptions(CHART_THEMES[theme])
    seriesRef.current?.actual.applyOptions({ color: LINE_COLORS[theme].actual })
    seriesRef.current?.predicted.applyOptions({ color: LINE_COLORS[theme].predicted })
  }, [theme])

  return (
    <div style={{ marginBottom: 32 }}>
      <h3 style={{ background: 'var(--bg)', color: 'var(--text)', fontSize: 14, fontWeight: 600, paddingBottom: 12 }}>
        Actual vs Predicted (Test Period)
      </h3>
      <div ref={containerRef} style={SWIPES} />
    </div>
  )
}
