import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { dashboardHtml } from '../src/dashboard-html.js';
import { toSchemaV2Presentation } from '../src/presentation-adapter.js';
import type { Report } from '../src/model.js';

// Regression coverage for the dashboard presentation: one coherent Fix Studio / Code Explorer layout, with the
// legacy operations sections (filters, Durable Rescan, Migration Progress) integrated into the collapsible Operations panel
// rather than rendered as stray sections above the application shell.

const report: Report = {
  schemaVersion: 2, kind: 'rtl-risk-report', policyDigest: 'policy', inputDigest: 'input', files: ['a.tsx'], skipped: [], evidence: [], diagnostics: [],
  findings: [{ id: 'f1', ruleId: 'R1', ruleVersion: 1, category: 'MANUAL_REVIEW', severity: 'Major', confidence: 'High', title: 'Physical margin', sourceMechanism: 'css', applications: [], path: 'a.tsx', range: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 1, line: 1, column: 2 } }, original: 'x', context: 'x', ownership: 'owner', rationale: 'x', treatment: 'review', evidenceIds: [], relatedLocations: [], issueIds: [], suggestion: null, limitation: 'x' } as never],
  metrics: { byCategory: { MANUAL_REVIEW: 1 }, bySeverity: { Major: 1 }, byConfidence: { High: 1 }, uniqueAffectedFiles: 1, referenceCaseIds: [] }, complete: true,
} as unknown as Report;

function render(): JSDOM {
  const html = dashboardHtml(toSchemaV2Presentation(report));
  // The client talks to the companion when it is available; the test renders offline.
  return new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'http://127.0.0.1:4320/', beforeParse(window) { window.fetch = () => Promise.reject(new Error('offline')); } });
}

const textOf = (elements: Element[]) => elements.map(element => (element.textContent || '').trim());

describe('dashboard presentation', () => {
  it('renders one application shell and no legacy section outside the Operations panel', async () => {
    const dom = render();
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      const document = dom.window.document;
      const dashboard = document.getElementById('dashboard')!;
      expect(dashboard.querySelectorAll(':scope > .app')).toHaveLength(1);
      expect(dashboard.querySelectorAll('.app').length).toBe(1);
      for (const title of ['Durable Rescan', 'Migration Progress']) {
        const headings = [...document.querySelectorAll('h2')].filter(heading => heading.textContent?.trim() === title);
        expect(headings, title).toHaveLength(1);
        expect(headings[0].closest('.operations'), title).not.toBeNull();
        expect(headings[0].parentElement?.parentElement === dashboard, title).toBe(false);
      }
      const filters = [...document.querySelectorAll('strong')].filter(node => node.textContent?.trim() === 'Findings: search and filters');
      expect(filters).toHaveLength(1);
      expect(filters[0].closest('.operations')).toBeNull();
    } finally { dom.window.close(); }
  });

  it('keeps the Operations panel collapsible and loads its stylesheet and theme tokens', async () => {
    const dom = render();
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      const document = dom.window.document;
      const operations = document.querySelector('details.operations, .operations');
      expect(operations?.tagName).toBe('DETAILS');
      expect(operations!.querySelector('summary')?.textContent).toContain('Operations');
      const css = [...document.querySelectorAll('style')].map(style => style.textContent || '').join('\n');
      expect(css).toContain('.operations{');
      expect(css).toContain('.operation-body{');
      expect(css).toContain('--purple');
    } finally { dom.window.close(); }
  });

  it('renders the Code Explorer shell with navigation, findings and review panes', async () => {
    const dom = render();
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      const document = dom.window.document;
      const buttons = textOf([...document.querySelectorAll('button')]);
      expect(buttons.some(text => text.includes('Code Explorer'))).toBe(true);
      expect(buttons.some(text => text.includes('Findings'))).toBe(true);
      expect(document.querySelector('.workspace')).not.toBeNull();
      expect(document.querySelector('.explorer-pane')).not.toBeNull();
      expect(document.querySelector('.findings-pane')).not.toBeNull();
      expect(document.querySelector('.review-pane')).not.toBeNull();
    } finally { dom.window.close(); }
  });

  it('keeps the Fix Studio review entry, the Before/After section and the selected finding available', async () => {
    const dom = render();
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      const document = dom.window.document;
      const headings = textOf([...document.querySelectorAll('h2,strong')]);
      expect(headings).toContain('Prepare all, then review');
      expect(headings).toContain('Review one by one');
      expect(headings).toContain('Before / After (Code)');
      expect(headings).toContain('Decision');
      expect(document.querySelector('.findings-pane')?.textContent).toContain('Physical margin');
    } finally { dom.window.close(); }
  });

  it('keeps the packaged dashboard markup free of a second copy of the Analysis Scope block', () => {
    const html = dashboardHtml(toSchemaV2Presentation(report));
    expect(html.split('Durable Rescan').length - 1).toBe(1);
    expect(html.split('Migration Progress').length - 1).toBe(1);
  });
});
