import { join } from 'node:path';
import type { ActionFailure, CaptureEnvironment, ContentRegionObservation, MockInfo } from './browser.js';
import type { Mode } from './config/load.js';
import type { Scenario } from './config/schema.js';
import type { ComparisonMetrics, ShiftAnalysis } from './comparison.js';
import type { errorRecord } from './errors.js';
import { atomicWrite, jsonText, readBounded, MiB } from './files.js';
import type { Dimensions } from './png.js';

export const artifactNames = {
  reference: 'reference.png',
  actual: 'actual.png',
  diff: 'diff.png',
  overlay: 'overlay.png',
  diagnostic: 'diagnostic.png',
  json: 'report.json',
  html: 'report.html',
} as const;

export interface Report {
  schemaVersion: 1;
  toolVersion: string;
  runId: string;
  startedAt: string;
  durationMs: number;
  project: string;
  scenario: string;
  mode: Mode;
  executionStatus: 'success' | 'error';
  comparisonStatus: 'not-run' | 'match' | 'different';
  referenceType: 'original' | 'approved' | null;
  url?: string;
  finalUrl?: string;
  capture: Scenario['capture'];
  configurationHash: string;
  environmentPolicy: Scenario['environment'];
  environment?: CaptureEnvironment;
  environmentDifferences?: string[];
  authenticated: boolean;
  sandboxEnabled: boolean;
  fixedTime?: string;
  mocks: MockInfo[];
  failure?: ActionFailure;
  reference?: Dimensions;
  actual?: Dimensions & { sha256: string };
  comparison?: ComparisonMetrics;
  contentComparison?: ComparisonMetrics;
  contentRegions?: ContentRegionObservation[];
  shiftAnalysis?: ShiftAnalysis;
  approved?: { path: string; sha256: string; approvedAt: string; fromReview: boolean };
  resultDir: string;
  reportPath: string;
  artifacts: { -readonly [Key in keyof typeof artifactNames]?: typeof artifactNames[Key] };
  warnings: string[];
  errors: ReturnType<typeof errorRecord>[];
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function htmlList(items: string[]) {
  return items.length ? `<ul>${items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '';
}

function size(dimensions: Dimensions | undefined) {
  return dimensions ? `${dimensions.width} × ${dimensions.height}` : '—';
}

export function renderHtml(report: Report) {
  const title = `${report.project} / ${report.scenario}`;
  const m = report.comparison;
  const stats: [string, string][] = [
    ['Page', report.finalUrl ?? report.url ?? '—'],
    ['Mode', report.mode],
    ['Execution', report.executionStatus],
    ['Comparison', report.comparisonStatus],
    ['Reference type', report.referenceType ?? '—'],
    ['Reference size', size(report.reference)],
    ['Actual size', size(report.actual)],
  ];
  if (m) {
    stats.push(
      ['Dimensions', m.dimensionsMatch ? 'Match' : `Different (width ${m.widthDelta}, height ${m.heightDelta})`],
      ['Compared pixels', String(m.comparedPixels)],
      ['Different pixels', `${m.differentPixels} (${m.diffPercentage.toFixed(3)}%)`],
      ['Tolerance', m.withinTolerance ? 'Within limits' : 'Outside limits'],
      ['Color threshold', String(m.threshold)],
      ['Allowed differences', [
        m.maxDiffPixelRatio === undefined ? undefined : `${m.maxDiffPixelRatio * 100}%`,
        m.maxDiffPixels === undefined ? undefined : `${m.maxDiffPixels} pixels`,
      ].filter(value => value !== undefined).join(' and ')],
      ['Excluded pixels', String(m.maskedPixels)],
      ['Pixels without counterpart', String(m.uncomparedPixels)],
    );
  }
  if (report.contentComparison) stats.push(['Compared after confirmed empty content', `${report.contentComparison.differentPixels} (${report.contentComparison.diffPercentage.toFixed(3)}%)`]);
  const both = report.artifacts.reference && report.artifacts.actual && report.reference && report.actual;
  const shiftRegions = report.shiftAnalysis?.regions ?? [];
  const contentRegions = report.contentRegions ?? [];
  const canvasWidth = both ? Math.max(report.reference!.width, report.actual!.width) : 1;
  const canvasHeight = both ? Math.max(report.reference!.height, report.actual!.height) : 1;
  const pickerWidth = report.reference?.width ?? 1;
  const pickerHeight = report.reference?.height ?? 1;
  const shiftRows = shiftRegions.length ? `<h2>Possible pixel offsets</h2><table><thead><tr><th>Region</th><th>Result</th><th>Difference</th></tr></thead><tbody>${shiftRegions.map((region, index) => {
    const area = region.analyzed ?? region.requested;
    const before = region.beforeDifferentPixels === undefined ? '—' : String(region.beforeDifferentPixels);
    const after = region.afterDifferentPixels === undefined ? '—' : String(region.afterDifferentPixels);
    const result = region.status === 'suggested'
      ? `Move actual ${region.dx! >= 0 ? 'right' : 'left'} ${Math.abs(region.dx!)} px and ${region.dy! >= 0 ? 'down' : 'up'} ${Math.abs(region.dy!)} px${region.atSearchLimit ? ' (search limit)' : ''}`
      : region.status === 'unusable' ? `Unavailable: ${region.reason ?? 'insufficient pixels'}` : 'No confident offset';
    const difference = region.improvementPixels === undefined ? `${before} → ${after}`
      : `${before} → ${after} (${region.improvementPixels} px, ${(region.improvementRatio! * 100).toFixed(1)}%)`;
    const button = both && region.analyzed ? `<button type="button" data-shift-highlight="${index}">${escapeHtml(result)}</button>` : escapeHtml(result);
    return `<tr><td>(${area.x}, ${area.y}) · ${area.width} × ${area.height}</td><td>${button}</td><td>${difference}</td></tr>`;
  }).join('')}</tbody></table>` : '';
  const contentRows = contentRegions.length ? `<h2>Content regions</h2><table><thead><tr><th>Region</th><th>State</th><th>Observed state</th></tr></thead><tbody>${contentRegions.map((region, index) => {
    const state = region.status === 'excluded' ? 'Not checked: confirmed empty state' : region.status === 'compared' ? 'Compared: rows are visible' : region.status;
    const observed = `${region.rows} visible row(s), ${region.emptyStates} visible empty state(s)${region.reason ? ` · ${escapeHtml(region.reason)}` : ''}`;
    const action = both && region.actual ? `<button type="button" data-content-highlight="${index}">${escapeHtml(state)}</button>` : escapeHtml(state);
    return `<tr><td>${escapeHtml(region.label)} · (${region.reference.x}, ${region.reference.y}) · ${region.reference.width} × ${region.reference.height}</td><td>${action}</td><td>${observed}</td></tr>`;
  }).join('')}</tbody></table>` : '';
  const panels = [
    ['reference', 'Reference'], ['actual', 'Actual'], ['diff', 'Diff'], ['overlay', 'Overlay PNG'], ['diagnostic', 'Diagnostic'],
  ] as const;
  const figures = panels.filter(([key]) => report.artifacts[key]).map(([key, label]) => {
    const image = `<img src="${artifactNames[key]}" alt="${label} screenshot">`;
    const dimensions = key === 'reference' ? report.reference : key === 'actual' ? report.actual : undefined;
    const boxes = dimensions ? contentRegions.map((region, index) => {
      const box = key === 'reference' ? region.reference : region.actual;
      return box ? `<div class="content-box" data-content-panel-box="${key}-${index}" hidden style="left:${100 * box.x / dimensions.width}%;top:${100 * box.y / dimensions.height}%;width:${100 * box.width / dimensions.width}%;height:${100 * box.height / dimensions.height}%"></div>` : '';
    }).join('') : '';
    const body = key === 'reference' ? `<div class="scroll pick-scroll"><div class="pick-canvas">${image}${boxes}<div id="picker-box" hidden></div></div></div>` : `<div class="scroll"><div class="panel-canvas">${image}${boxes}</div></div>`;
    return `<figure data-panel="${key}"><figcaption>${label} · <a href="${artifactNames[key]}">Open PNG</a></figcaption>${body}</figure>`;
  }).join('');
  const toolbar = figures ? `<div class="toolbar" aria-label="Image views">
    <button type="button" data-view="all" aria-pressed="true">Side by side</button>
    ${panels.filter(([key]) => report.artifacts[key]).map(([key, label]) =>
      `<button type="button" data-view="${key}" aria-pressed="false">${label}</button>`).join('')}
    ${both ? '<button type="button" data-view="blend" aria-pressed="false">Adjust overlay</button>' : ''}
    <label><input id="native" type="checkbox"> Original scale</label>
    </div>` : '';
  const shiftBoxes = shiftRegions.map((region, index) => region.analyzed ? `<div class="shift-box" data-shift-box="${index}" hidden style="left:${100 * region.analyzed.x / canvasWidth}%;top:${100 * region.analyzed.y / canvasHeight}%;width:${100 * region.analyzed.width / canvasWidth}%;height:${100 * region.analyzed.height / canvasHeight}%"></div>` : '').join('');
  const contentReferenceBoxes = contentRegions.map((region, index) => `<div class="content-box" data-content-reference-box="${index}" hidden style="left:${100 * region.reference.x / canvasWidth}%;top:${100 * region.reference.y / canvasHeight}%;width:${100 * region.reference.width / canvasWidth}%;height:${100 * region.reference.height / canvasHeight}%"></div>`).join('');
  const contentActualBoxes = contentRegions.map((region, index) => region.actual ? `<div class="content-box" data-content-actual-box="${index}" hidden style="left:${100 * region.actual.x / canvasWidth}%;top:${100 * region.actual.y / canvasHeight}%;width:${100 * region.actual.width / canvasWidth}%;height:${100 * region.actual.height / canvasHeight}%"></div>` : '').join('');
  const canvas = both ? `<figure data-panel="blend" hidden><figcaption>
    <label for="opacity">Actual opacity</label> <input id="opacity" type="range" min="0" max="1" step="0.01" value="0.5">
    </figcaption><div class="scroll"><div class="blend" style="width:${canvasWidth}px;aspect-ratio:${canvasWidth} / ${canvasHeight}">
    <img src="reference.png" alt="Reference layer" style="width:${100 * report.reference!.width / Math.max(report.reference!.width, report.actual!.width)}%">
    <img id="blend-actual" src="actual.png" alt="Actual layer" style="width:${100 * report.actual!.width / Math.max(report.reference!.width, report.actual!.width)}%">
    ${shiftBoxes}${contentReferenceBoxes}${contentActualBoxes}
    </div></div></figure>` : '';
  const legend = report.artifacts.diff ? '<p class="legend"><span>Red differences</span><span>Slate excluded</span><span>Purple reference only</span><span>Teal actual only</span></p>' : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Design Compare</title>
<style>
  :root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}
  body{margin:0;padding:clamp(16px,4vw,48px);background:Canvas;color:CanvasText}
  main{max-width:1600px;margin:auto} h1{margin-top:0;font-size:clamp(1.5rem,3vw,2.4rem);overflow-wrap:anywhere}
  a{color:LinkText} dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 16px}
  dt{font-weight:600} dd{margin:0;overflow-wrap:anywhere}.toolbar, .legend{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:20px 0}
  button{font:inherit;padding:.35rem .65rem;border:1px solid GrayText;border-radius:4px;cursor:pointer}
  button[aria-pressed=true]{background:Highlight;color:HighlightText}.panels{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr))}
  figure{margin:0;min-width:0;border:1px solid GrayText;border-radius:6px;overflow:hidden}table{border-collapse:collapse;max-width:100%;margin:16px 0}th,td{padding:7px 10px;border:1px solid GrayText;text-align:left;vertical-align:top}
  figcaption{padding:10px 12px;border-bottom:1px solid GrayText;font-weight:600}
  .scroll{overflow:auto;max-height:80vh;background:repeating-conic-gradient(#8882 0% 25%,#8884 0% 50%) 0 0/16px 16px}
  img{max-width:100%;height:auto;display:block} .native img,.native .blend{max-width:none;image-rendering:pixelated}
  .blend,.panel-canvas{position:relative;max-width:100%}.blend img{position:absolute;inset:0 auto auto 0} #blend-actual{opacity:.5}.shift-box,.content-box{position:absolute;box-sizing:border-box;outline:3px solid #ffb000;outline-offset:-3px;pointer-events:none}.content-box{outline-color:#007acc}.pick-canvas{position:relative;display:inline-block;line-height:0}.pick-canvas img{max-width:100%}#picker-box{position:absolute;box-sizing:border-box;border:3px solid #007acc;background:#007acc22;pointer-events:none}.picker{margin-top:28px}.picker textarea{display:block;width:min(100%,760px);font:13px ui-monospace,monospace;white-space:pre}
  .legend span::before{content:'';display:inline-block;width:.7em;height:.7em;margin-right:.35em;background:var(--swatch)}
  .legend span:nth-child(1){--swatch:#ff0000}.legend span:nth-child(2){--swatch:#84a7bb}.legend span:nth-child(3){--swatch:#7d37c6}.legend span:nth-child(4){--swatch:#00a89a}
  @media(max-width:450px){dl{grid-template-columns:1fr}dd{margin-bottom:5px}}
</style></head>
<body><main><h1>${escapeHtml(title)}</h1>
<p><a href="report.json">JSON report</a></p>
<dl>${stats.map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>
${report.warnings.length ? '<h2>Warnings</h2>' + htmlList(report.warnings) : ''}
${report.errors.length ? '<h2>Errors</h2>' + htmlList(report.errors.map(({ code, message }) => `${code} · ${message}`)) : ''}
${m?.ignoreRegions.length ? '<h2>Excluded regions</h2>' + htmlList(m.ignoreRegions.map(region =>
    `(${region.x}, ${region.y}) · ${region.width} × ${region.height} · ${region.reason}`)) : ''}
${shiftRows}
${contentRows}
${toolbar}${legend}<div class="panels">${figures}${canvas}</div>
${both ? `<section class="picker"><h2>Reference region picker</h2><p>Enable selection, then drag over the Reference PNG. Coordinates use the PNG's original pixels.</p><div class="toolbar"><button id="picker-enable" type="button" aria-pressed="false">Select region</button><button id="picker-clear" type="button">Reset</button><button id="picker-copy" type="button">Copy JSON</button></div><label>Scenario fragment<textarea id="picker-json" readonly rows="12" aria-label="Scenario fragment"></textarea></label></section>` : ''}
</main><script>
  const panels = [...document.querySelectorAll('[data-panel]')];
  const buttons = [...document.querySelectorAll('[data-view]')];
  for (const button of buttons) button.addEventListener('click', () => {
    const view = button.dataset.view;
    for (const item of buttons) item.setAttribute('aria-pressed', String(item === button));
    for (const panel of panels) panel.hidden = view === 'all' ? panel.dataset.panel === 'blend' : panel.dataset.panel !== view;
  });
  document.getElementById('native')?.addEventListener('change', event => document.body.classList.toggle('native', event.target.checked));
  document.getElementById('opacity')?.addEventListener('input', event => document.getElementById('blend-actual').style.opacity = event.target.value);
  for (const button of document.querySelectorAll('[data-shift-highlight]')) button.addEventListener('click', () => {
    const index = button.dataset.shiftHighlight;
    const blend = document.querySelector('[data-panel="blend"]');
    for (const item of buttons) item.setAttribute('aria-pressed', String(item.dataset.view === 'blend'));
    for (const panel of panels) panel.hidden = panel !== blend;
    for (const box of document.querySelectorAll('[data-shift-box]')) box.hidden = box.dataset.shiftBox !== index;
    document.querySelector('[data-shift-box="' + index + '"]')?.scrollIntoView({ block: 'center', inline: 'center' });
  });
  for (const button of document.querySelectorAll('[data-content-highlight]')) button.addEventListener('click', () => {
    const index = button.dataset.contentHighlight;
    const blend = document.querySelector('[data-panel="blend"]');
    for (const item of buttons) item.setAttribute('aria-pressed', String(item.dataset.view === 'blend'));
    for (const panel of panels) panel.hidden = panel !== blend;
    for (const box of document.querySelectorAll('[data-content-reference-box], [data-content-actual-box], [data-content-panel-box]')) {
      const panelBox = box.dataset.contentPanelBox;
      box.hidden = box.dataset.contentReferenceBox !== index && box.dataset.contentActualBox !== index && !panelBox?.endsWith('-' + index);
    }
    document.querySelector('[data-content-reference-box="' + index + '"]')?.scrollIntoView({ block: 'center', inline: 'center' });
  });
  const pickerImage = document.querySelector('[data-panel="reference"] .pick-canvas img');
  const pickerBox = document.getElementById('picker-box');
  const pickerEnable = document.getElementById('picker-enable');
  const pickerClear = document.getElementById('picker-clear');
  const pickerCopy = document.getElementById('picker-copy');
  const pickerJson = document.getElementById('picker-json');
  let pickerStart, pickerSelection;
  const pickerEnabled = () => pickerEnable?.getAttribute('aria-pressed') === 'true';
  const pickerPoint = event => { const bounds = pickerImage.getBoundingClientRect(); return { x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)), y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) }; };
  const drawPicker = selection => { pickerBox.hidden = !selection; if (!selection) return; pickerBox.style.left = 100 * selection.x + '%'; pickerBox.style.top = 100 * selection.y + '%'; pickerBox.style.width = 100 * selection.width + '%'; pickerBox.style.height = 100 * selection.height + '%'; };
  const writePicker = selection => { if (!selection) { pickerJson.value = ''; return; } const left = Math.max(0, Math.min(${pickerWidth - 1}, Math.round(selection.x * ${pickerWidth}))), top = Math.max(0, Math.min(${pickerHeight - 1}, Math.round(selection.y * ${pickerHeight}))); const right = Math.max(left + 1, Math.min(${pickerWidth}, Math.round((selection.x + selection.width) * ${pickerWidth}))), bottom = Math.max(top + 1, Math.min(${pickerHeight}, Math.round((selection.y + selection.height) * ${pickerHeight}))); const reference = { x: left, y: top, width: right - left, height: bottom - top }; pickerJson.value = JSON.stringify({ comparison: { contentRegions: [{ id: 'content-region', label: 'Content region', reference, container: { testId: 'replace-container' }, rows: { testId: 'replace-row' }, emptyState: { testId: 'replace-empty' }, whenEmpty: 'exclude' }] } }, null, 2); };
  pickerEnable?.addEventListener('click', () => pickerEnable.setAttribute('aria-pressed', String(!pickerEnabled())));
  pickerClear?.addEventListener('click', () => { pickerStart = undefined; pickerSelection = undefined; drawPicker(); writePicker(); });
  pickerCopy?.addEventListener('click', async () => { try { await navigator.clipboard.writeText(pickerJson.value); pickerCopy.textContent = 'Copied'; } catch { pickerJson.focus(); pickerJson.select(); pickerCopy.textContent = 'Select JSON'; } });
  pickerImage?.addEventListener('dragstart', event => event.preventDefault());
  pickerImage?.addEventListener('pointerdown', event => { if (!pickerEnabled()) return; pickerImage.setPointerCapture(event.pointerId); pickerStart = pickerPoint(event); pickerSelection = { x: pickerStart.x, y: pickerStart.y, width: 0, height: 0 }; drawPicker(pickerSelection); });
  pickerImage?.addEventListener('pointermove', event => { if (!pickerStart) return; const point = pickerPoint(event); pickerSelection = { x: Math.min(pickerStart.x, point.x), y: Math.min(pickerStart.y, point.y), width: Math.abs(point.x - pickerStart.x), height: Math.abs(point.y - pickerStart.y) }; drawPicker(pickerSelection); });
  pickerImage?.addEventListener('pointerup', () => { if (!pickerStart) return; pickerStart = undefined; if (pickerSelection.width * ${pickerWidth} < 2 || pickerSelection.height * ${pickerHeight} < 2) { pickerSelection = undefined; drawPicker(); } writePicker(pickerSelection); });
</script></body></html>\n`;
}

export async function saveArtifact(report: Report, key: 'reference' | 'actual' | 'diff' | 'overlay' | 'diagnostic', data: Buffer) {
  await atomicWrite(join(report.resultDir, artifactNames[key]), data);
  Object.assign(report.artifacts, { [key]: artifactNames[key] });
}

export async function writeReport(report: Report) {
  report.artifacts.json = artifactNames.json;
  report.artifacts.html = artifactNames.html;
  await atomicWrite(join(report.resultDir, artifactNames.html), renderHtml(report));
  await atomicWrite(report.reportPath, jsonText(report));
}

export function readReport(path: string) {
  return readBounded(path, 8 * MiB, 'Review report');
}

export function terminalReport(report: Report) {
  const m = report.comparison;
  const lines = [
    `Design Compare · ${report.project} / ${report.scenario} · ${report.mode}`,
    `Execution: ${report.executionStatus} · Comparison: ${report.comparisonStatus}`,
  ];
  if (m) {
    lines.push(
      `Reference: ${size(report.reference)} · Actual: ${size(report.actual)}`,
      `Different: ${m.differentPixels} / ${m.comparedPixels} (${m.diffPercentage.toFixed(3)}%) · Within tolerance: ${m.withinTolerance ? 'yes' : 'no'}`,
      `Allowed: ${[m.maxDiffPixelRatio === undefined ? undefined : `${m.maxDiffPixelRatio * 100}%`,
        m.maxDiffPixels === undefined ? undefined : `${m.maxDiffPixels} pixels`].filter(value => value !== undefined).join(' and ')}`,
    );
  }
  if (report.shiftAnalysis) {
    const suggested = report.shiftAnalysis.regions.filter(region => region.status === 'suggested').length;
    lines.push(`Shift analysis: ${suggested} suggested of ${report.shiftAnalysis.regions.length} region(s)`);
    for (const region of report.shiftAnalysis.regions) {
      const area = region.analyzed ?? region.requested;
      const before = region.beforeDifferentPixels === undefined ? '—' : String(region.beforeDifferentPixels);
      const after = region.afterDifferentPixels === undefined ? '—' : String(region.afterDifferentPixels);
      const offset = region.status === 'suggested'
        ? `dx ${region.dx}, dy ${region.dy}${region.atSearchLimit ? ' (search limit)' : ''}` : region.status.replace(/-/g, ' ');
      lines.push(`Shift region (${area.x}, ${area.y}) ${area.width}×${area.height}: ${offset}; ${before} → ${after}`);
    }
  }
  if (report.contentRegions?.length) {
    for (const region of report.contentRegions) {
      lines.push(`Content region ${region.id}: ${region.status}; ${region.rows} row(s), ${region.emptyStates} empty state(s)${region.reason ? `; ${region.reason}` : ''}`);
    }
    if (report.contentComparison) lines.push(`Compared after confirmed empty content: ${report.contentComparison.differentPixels} / ${report.contentComparison.comparedPixels} (${report.contentComparison.diffPercentage.toFixed(3)}%)`);
  }
  if (report.approved) lines.push(`Approved: ${report.approved.path}`);
  for (const warning of report.warnings) lines.push(`Warning: ${warning}`);
  for (const { code, message } of report.errors) lines.push(`${code}: ${message}`);
  if (report.artifacts.json) lines.push(`Report: ${report.reportPath}`);
  for (const key of ['actual', 'diff', 'html', 'diagnostic'] as const) {
    if (report.artifacts[key]) lines.push(`${key}: ${join(report.resultDir, artifactNames[key])}`);
  }
  return lines.join('\n');
}
