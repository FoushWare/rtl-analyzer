import { it, expect } from 'vitest';
import { extractCss } from '../src/css.js';
import { detect } from '../src/rules.js';
import { emptyPolicy } from '../src/policy.js';
import { proposeTransformation } from '../src/transformations.js';
import { composeWorkflowFile } from '../src/review-workflow.js';

// Automatic candidates for physical border sides. The candidate is generated from the stylesheet itself, with no
// cssProposals entry and no hand-written digest. Direction declarations on unrelated selectors must not block it;
// declarations that can affect the same element (same rule, or a root-level selector) still do.

const css = 'libs/design-system/src/styles.css';
const findingsOf = (source: string) => detect(extractCss(css, source).evidence, new Map([[css, source]]), { ...emptyPolicy, ownership: { css: 'custom-css', 'react-inline': 'custom-inline' } }, []);
const physical = (source: string) => findingsOf(source).filter(f => f.ruleId === 'RTL.CSS.PHYSICAL' || f.ruleId === 'RTL.GEOMETRY.EDGE');
const propose = (source: string) => physical(source).map(f => proposeTransformation(f, source));

const headerDivider = '.header-divider {\n  height: 20px;\n  border-left: 1px solid #e7eaf1;\n  margin-left: 6px;\n}\n';
const unrelatedDirection = '.amount, .kpi-value {\n  direction: ltr;\n  unicode-bidi: isolate;\n}\n';

it('generates the header-divider border candidate from the stylesheet, even when an unrelated rule sets direction', () => {
  const source = headerDivider + unrelatedDirection;
  const border = physical(source).find(f => f.original.startsWith('border-left'));
  expect(border).toBeDefined();
  const proposal = proposeTransformation(border!, source);
  const after = composeWorkflowFile(source, [proposal.patch]);
  expect(after).toBe(source.replace('border-left: 1px solid #e7eaf1;', 'border-inline-start: 1px solid #e7eaf1;'));
  expect(physical(after).some(f => f.original.startsWith('border-'))).toBe(false);
});

it('maps border-right to border-inline-end and keeps the declaration value and comments', () => {
  const source = '.badge {\n  border-right: 2px solid red; /* keep */\n}\n';
  const f = physical(source)[0];
  const after = composeWorkflowFile(source, [proposeTransformation(f, source).patch]);
  expect(after).toBe('.badge {\n  border-inline-end: 2px solid red; /* keep */\n}\n');
});

it('refuses a border candidate when a direction declaration is in the same rule', () => {
  const source = '.header-divider {\n  border-left: 1px solid #e7eaf1;\n  direction: ltr;\n}\n';
  const f = physical(source).find(x => x.original.startsWith('border-left'))!;
  expect(() => proposeTransformation(f, source)).toThrow(/CSS_DIRECTIONAL_DIRECTION_OR_WRITING_MODE_REVIEW/);
});

it('refuses a border candidate when a root-level selector sets direction or writing mode', () => {
  for (const rootRule of ['html { direction: ltr; }\n', 'body { writing-mode: vertical-rl; }\n', ':root { direction: ltr; }\n', '* { direction: ltr; }\n']) {
    const source = headerDivider + rootRule;
    const f = physical(source).find(x => x.original.startsWith('border-left'))!;
    expect(() => proposeTransformation(f, source), rootRule).toThrow(/CSS_DIRECTIONAL_DIRECTION_OR_WRITING_MODE_REVIEW/);
  }
});

it('keeps an intentional physical border out of automatic candidates', () => {
  const source = '.arrow-left {\n  /* rtl-physical: the arrow always points left */\n  border-left: 2px solid red;\n}\n';
  const f = physical(source).find(x => x.original.startsWith('border-left'));
  if (f) expect(() => proposeTransformation(f, source)).toThrow(/CSS_DIRECTIONAL_INTENTIONAL_PHYSICAL|CSS_DIRECTIONAL_/);
});

it('rejects a stale finding range rather than patching changed source', () => {
  const source = headerDivider;
  const f = physical(source).find(x => x.original.startsWith('border-left'))!;
  // A longer value shifts every later offset, so the old finding range no longer matches the source.
  const edited = source.replace('height: 20px;', 'height: 2000px;');
  expect(() => proposeTransformation(f, edited)).toThrow();
});

it('still proposes the existing margin and padding conversions unchanged', () => {
  const source = '.brand {\n  margin-left: 12px;\n  padding-right: 4px;\n}\n';
  const after = composeWorkflowFile(source, propose(source).map(p => p.patch));
  expect(after).toBe('.brand {\n  margin-inline-start: 12px;\n  padding-inline-end: 4px;\n}\n');
});
