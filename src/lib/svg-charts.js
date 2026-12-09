// Server-rendered inline SVG bar charts (DESIGN.md §6). No chart library, no external requests:
// the string returned here is trusted markup, which is why views may use <%- %> for it.

const WIDTH = 720;
const HEIGHT = 220;
const PAD_TOP = 18;
const PAD_BOTTOM = 34;
const PAD_LEFT = 8;
const PAD_RIGHT = 8;

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * @param {object} options
 * @param {Array<{label: string, value: number}>} options.series
 * @param {string} options.title     accessible name for the chart
 * @param {string} [options.unit]    e.g. "days"
 * @param {string} [options.kind]    "present" | "leave" (colours only)
 */
export function barChart({ series, title, unit = 'days', kind = 'present' }) {
  const bars = Array.isArray(series) ? series : [];
  const maxValue = Math.max(1, ...bars.map((bar) => Math.max(0, Math.trunc(bar.value))));
  const plotHeight = HEIGHT - PAD_TOP - PAD_BOTTOM;
  const plotWidth = WIDTH - PAD_LEFT - PAD_RIGHT;
  const slot = bars.length > 0 ? plotWidth / bars.length : plotWidth;
  const barWidth = Math.max(6, Math.min(38, slot * 0.62));

  const fill = kind === 'leave' ? '#ef4444' : '#6366f1';

  const parts = bars.map((bar, index) => {
    const value = Math.max(0, Math.trunc(bar.value));
    const height = value === 0 ? 0 : Math.max(2, Math.round((value / maxValue) * plotHeight));
    const x = Math.round(PAD_LEFT + slot * index + (slot - barWidth) / 2);
    const y = PAD_TOP + plotHeight - height;
    const centre = Math.round(PAD_LEFT + slot * index + slot / 2);
    const valueLabel =
      value > 0
        ? `<text class="chart-value" x="${centre}" y="${y - 5}" text-anchor="middle">${value}</text>`
        : '';
    const barShape =
      height > 0
        ? `<rect x="${x}" y="${y}" width="${barWidth}" height="${height}" rx="3" fill="${fill}"></rect>`
        : '';
    return (
      `<g class="chart-bar">` +
      `<title>${escapeXml(bar.label)}: ${value} ${escapeXml(unit)}</title>` +
      barShape +
      valueLabel +
      `<text class="chart-label" x="${centre}" y="${HEIGHT - 14}" text-anchor="middle">${escapeXml(bar.label)}</text>` +
      `</g>`
    );
  });

  return (
    `<svg class="chart" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${escapeXml(title)}" ` +
    `preserveAspectRatio="xMidYMid meet">` +
    `<title>${escapeXml(title)}</title>` +
    `<line class="chart-axis" x1="${PAD_LEFT}" y1="${PAD_TOP + plotHeight}" x2="${WIDTH - PAD_RIGHT}" y2="${PAD_TOP + plotHeight}"></line>` +
    parts.join('') +
    `</svg>`
  );
}
