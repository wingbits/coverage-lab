/**
 * Where a chart's tooltip goes: beside the point, flipped to its left on the
 * chart's right half so it stays inside the chart.
 */
export function tooltipStyle(x: number, top: number, width: number, gap = 14): React.CSSProperties {
  return x > width / 2 ? { right: width - x + gap, top } : { left: x + gap, top };
}
