import { join } from 'node:path';
import type { ActionFailure, CaptureEnvironment, MockInfo } from './browser.js';
import type { Mode } from './config/load.js';
import type { Scenario } from './config/schema.js';
import type { ComparisonMetrics } from './comparison.js';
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
  const both = report.artifacts.reference && report.artifacts.actual && report.reference && report.actual;
  const panels = [
    ['reference', 'Reference'], ['actual', 'Actual'], ['diff', 'Diff'], ['overlay', 'Overlay PNG'], ['diagnostic', 'Diagnostic'],
  ] as const;
  const figures = panels.filter(([key]) => report.artifacts[key]).map(([key, label]) => {
    return `<figure data-panel="${key}"><figcaption>${label} · <a href="${artifactNames[key]}">Open PNG</a></figcaption><div class="scroll"><img src="${artifactNames[key]}" alt="${label} screenshot"></div></figure>`;
  }).join('');
  const toolbar = figures ? `<div class="toolbar" aria-label="Image views">
    <button type="button" data-view="all" aria-pressed="true">Side by side</button>
    ${panels.filter(([key]) => report.artifacts[key]).map(([key, label]) =>
      `<button type="button" data-view="${key}" aria-pressed="false">${label}</button>`).join('')}
    ${both ? '<button type="button" data-view="blend" aria-pressed="false">Adjust overlay</button>' : ''}
    <label><input id="native" type="checkbox"> Original scale</label>
    </div>` : '';
  const canvas = both ? `<figure data-panel="blend" hidden><figcaption>
    <label for="opacity">Actual opacity</label> <input id="opacity" type="range" min="0" max="1" step="0.01" value="0.5">
    </figcaption><div class="scroll"><div class="blend" style="width:${Math.max(report.reference!.width, report.actual!.width)}px;aspect-ratio:${Math.max(report.reference!.width, report.actual!.width)} / ${Math.max(report.reference!.height, report.actual!.height)}">
    <img src="reference.png" alt="Reference layer" style="width:${100 * report.reference!.width / Math.max(report.reference!.width, report.actual!.width)}%">
    <img id="blend-actual" src="actual.png" alt="Actual layer" style="width:${100 * report.actual!.width / Math.max(report.reference!.width, report.actual!.width)}%">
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
  figure{margin:0;min-width:0;border:1px solid GrayText;border-radius:6px;overflow:hidden}
  figcaption{padding:10px 12px;border-bottom:1px solid GrayText;font-weight:600}
  .scroll{overflow:auto;max-height:80vh;background:repeating-conic-gradient(#8882 0% 25%,#8884 0% 50%) 0 0/16px 16px}
  img{max-width:100%;height:auto;display:block} .native img,.native .blend{max-width:none;image-rendering:pixelated}
  .blend{position:relative;max-width:100%}.blend img{position:absolute;inset:0 auto auto 0} #blend-actual{opacity:.5}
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
${toolbar}${legend}<div class="panels">${figures}${canvas}</div>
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
  if (report.approved) lines.push(`Approved: ${report.approved.path}`);
  for (const warning of report.warnings) lines.push(`Warning: ${warning}`);
  for (const { code, message } of report.errors) lines.push(`${code}: ${message}`);
  if (report.artifacts.json) lines.push(`Report: ${report.reportPath}`);
  for (const key of ['actual', 'diff', 'html', 'diagnostic'] as const) {
    if (report.artifacts[key]) lines.push(`${key}: ${join(report.resultDir, artifactNames[key])}`);
  }
  return lines.join('\n');
}
