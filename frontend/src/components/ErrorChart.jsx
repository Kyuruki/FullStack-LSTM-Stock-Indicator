import { useEffect, useRef } from 'react'
import { createChart, ColorType, LineStyle, LineSeries, AreaSeries } from 'lightweight-charts'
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

export default function ErrorChart({ dates, error, testRmse, decimals = 2, animationSpeed = 30 }) {
  const containerRef = useRef(null)
  const chartRef     = useRef(null)
  const theme        = useThemeValue()
  const themeRef     = useRef(theme)
  themeRef.current   = theme

  // Data effect — rebuilds + animates only when data changes
  useEffect(() => {
    if (!containerRef.current || !dates?.length) return

    const localization = { tickmarksPriceFormatter: clearAxisLabels(() => [errorSeries, rmseSeries]) }
    const chart = createChart(containerRef.current, {
      ...CHART_THEMES[themeRef.current],
      width:  containerRef.current.clientWidth,
      height: 200,
      localization,
      handleScroll: { vertTouchDrag: false }, // a finger moving up or down scrolls the page
    })
    chart.applyOptions({ rightPriceScale: { entireTextOnly: true } })
    chartRef.current = chart

    const errorSeries = chart.addSeries(AreaSeries, {
      lineColor:   '#ff4d4d',
      topColor:    'rgba(255,77,77,0.6)',
      bottomColor: 'rgba(255,77,77,0.0)',
      lineWidth:   1,
      title:       'Error',
      priceFormat: priceFormat(decimals),
    })
    const rmseSeries = chart.addSeries(LineSeries, {
      color:       '#ff4d4d',
      lineWidth:   1,
      lineStyle:   LineStyle.Dashed,
      title:       'RMSE',
      priceFormat: priceFormat(decimals),
    })

    const errorData = dates.map((d, i) => ({ time: d, value: error[i] }))
    const rmseData  = dates.map((d)    => ({ time: d, value: testRmse }))

    let done = 0
    function onSeriesDone() {
      if (++done === 2) showWholeChart(chart, localization)
    }

    const cancelError = animateChartData(errorSeries, errorData, animationSpeed, onSeriesDone)
    const cancelRmse  = animateChartData(rmseSeries,  rmseData,  animationSpeed, onSeriesDone)

    const stopFollowing = followWidth(chart, containerRef.current)

    return () => {
      cancelError()
      cancelRmse()
      stopFollowing()
      chart.remove()
      chartRef.current = null
    }
  }, [dates, error, testRmse, decimals, animationSpeed])

  // Theme effect — recolors existing chart, no rebuild, no re-animation
  useEffect(() => {
    chartRef.current?.applyOptions(CHART_THEMES[theme])
  }, [theme])

  return (
    <div style={{ marginBottom: 32 }}>
      <h3 style={{ background: 'var(--bg)', color: 'var(--text)', fontSize: 14, fontWeight: 600, paddingBottom: 12 }}>
        Prediction Error
      </h3>
      <div ref={containerRef} style={SWIPES} />
    </div>
  )
}
