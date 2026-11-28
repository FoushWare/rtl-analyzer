import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

// One continuous run per application, from a project with no rtl-preview.config.json:
// Guided Setup -> approve the exact plan -> Live Preview (Before/After) -> Accept -> Validate -> Apply -> Rollback.
// The product starts the companion and the application's dev server itself. Nothing here pre-starts or pre-configures them.
// Source bytes are checked with SHA-256 before Apply, after Apply and after Rollback; the audit trail is read from the
// companion's owner-only store; no file is written to the project besides the reviewed source.
interface Subject { name: string; port: number; path: string; readySelector: string; source: string; location: string; findingId: string; unboundFinding: string }
// Guided Setup derives a Live Preview binding only from reliable evidence: a physical-CSS finding whose context is a plain
// class rule. Both applications load the shared design-system stylesheet, so its `.brand-mark` rule is the finding each run
// reviews. `unboundFinding` is a finding with no derivable binding; it must stay fail-closed (no approval, no preview).
const shared = { source: 'libs/design-system/src/styles.css', location: 'styles.css:33:3', findingId: 'RTL.CSS.PHYSICAL:ecf95e3ab5ee9d97e51b7b4d', unboundFinding: 'RTL.BIDI.ISOLATION:741d2ce2aec3a86cf2db37ea' };
const subjects: Record<string, Subject> = {
  invoicing: { name: 'invoicing', port: 4200, path: '/invoices', readySelector: '.toolbar', ...shared },
  procurement: { name: 'procurement', port: 4201, path: '/', readySelector: '.toolbar', ...shared },
};
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

test('Guided Setup to Live Preview, Accept, Validate, Apply and Rollback restores the source exactly', async ({ page }, testInfo) => {
  const subject = subjects[String(testInfo.config.metadata?.guidedApp)];
  const workspace = String(testInfo.config.metadata?.guidedWorkspace ?? '');
  if (!subject || !workspace) throw new Error('GUIDED_FIXTURE_UNAVAILABLE');
  const project = join(workspace, 'project');
  const sourceFile = join(project, subject.source);
  const originalSha256 = digest(readFileSync(sourceFile, 'utf8'));
  const rollbackDialogs: string[] = [];
  page.on('dialog', dialog => { rollbackDialogs.push(dialog.message()); void dialog.accept(); });

  // Zero-config: the project has no preview configuration before or after Guided Setup.
  expect(existsSync(join(project, 'rtl-preview.config.json'))).toBe(false);

  // 1. Guided Setup. Both applications are discovered; only the one under test is selected and given explicit settings.
  await page.goto('http://127.0.0.1:4320/rtl-report-dashboard.html');
  const row = page.locator('.rtl-guided-row').filter({ has: page.locator('strong', { hasText: subject.name }) }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.rtl-guided-row')).toHaveCount(2);
  await row.locator('input[id^="rtl-guided-app-"]').check();
  await row.locator('details.rtl-guided-advanced summary').click();
  await row.locator('input[id^="rtl-guided-url-"]').fill(`http://127.0.0.1:${subject.port}${subject.path}`);
  await row.locator('input[id^="rtl-guided-selector-"]').fill(subject.readySelector);
  await row.locator('input[id^="rtl-guided-lang-"]').fill('lang');
  await row.locator('input[id^="rtl-guided-ltrval-"]').fill('en');
  await row.locator('input[id^="rtl-guided-rtlval-"]').fill('ar');
  await row.locator('.rtl-guided-extra').first().fill('demo=unmigrated-rtl');
  await row.getByRole('button', { name: 'Use these settings' }).click();
  await expect(page.getByText('Settings saved for this session')).toBeVisible();
  await page.locator('.rtl-guided-footer-bar .rtl-preview-primary').click();

  // 2. The exact plan is shown and nothing has started: the application's port is still free.
  await expect(page.getByRole('heading', { name: 'Approve the preview plan' }).or(page.getByText('Approve the preview plan'))).toBeVisible();
  await expect(page.getByText(`--port ${subject.port} --strictPort`)).toBeVisible();
  await expect(page.getByText('no rtl-preview.config.json is written')).toBeVisible();
  expect(await fetch(`http://127.0.0.1:${subject.port}/`).then(() => true, () => false)).toBe(false);
  await page.getByRole('button', { name: 'Approve and start preview' }).click();
  await expect(page.getByText('Live preview ready')).toBeVisible({ timeout: 120_000 });
  expect(existsSync(join(project, 'rtl-preview.config.json'))).toBe(false);
  expect(digest(readFileSync(sourceFile, 'utf8'))).toBe(originalSha256);

  // 3a. Fail closed: a finding with no derivable binding has no live preview and Approve is disabled.
  await page.goto(`http://127.0.0.1:4320/rtl-report-dashboard.html?finding=${encodeURIComponent(subject.unboundFinding)}`);
  await expect(page.getByText('Live preview ready')).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Start manual review' }).click();
  await expect(page.getByText('Approval is unavailable without a verified page/element binding').first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('button', { name: 'Approve fix' })).toBeDisabled();
  expect(digest(readFileSync(sourceFile, 'utf8'))).toBe(originalSha256);

  // 3b. Review the bound finding: the dashboard session keeps the ready preview across a reload; open the finding and start the review.
  await page.goto(`http://127.0.0.1:4320/rtl-report-dashboard.html?finding=${encodeURIComponent(subject.findingId)}`);
  await expect(page.getByText('Live preview ready')).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Start manual review' }).click();
  await page.getByRole('button', { name: new RegExp(subject.location.replace(/[.]/g, '\\.')) }).first().click();
  await expect(page.locator('.component-before .embedded-state')).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
  await expect(page.locator('iframe[title="Before: original application route"]').first()).toBeVisible();
  // Live After: the isolated candidate application answers for the same route; the original source is untouched.
  await expect(page.locator('.component-after .embedded-state')).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
  await expect(page.locator('iframe[title^="After:"]').first()).toBeVisible();
  expect(digest(readFileSync(sourceFile, 'utf8'))).toBe(originalSha256);

  // 4. Accept, Validate (the original source stays untouched), Apply, Rollback.
  await page.getByRole('button', { name: 'Approve proposed change' }).click();
  await expect(page.getByRole('heading', { name: 'Proposed change approved' })).toBeVisible();
  await page.getByRole('button', { name: 'Stay on this finding' }).click();
  await page.getByRole('button', { name: 'Validate changes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Validation passed' })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText('Your original source files have not changed.')).toBeVisible();
  expect(digest(readFileSync(sourceFile, 'utf8'))).toBe(originalSha256);

  await page.getByRole('button', { name: /^Apply 1 change/ }).click();
  await expect(page.getByRole('heading', { name: 'Apply changes to source' })).toBeVisible();
  await expect(page.getByRole('dialog').getByText(subject.source)).toBeVisible();
  await page.getByRole('button', { name: 'Apply to source' }).click();
  await expect(page.getByRole('heading', { name: 'Changes applied' })).toBeVisible({ timeout: 120_000 });
  const appliedSha256 = digest(readFileSync(sourceFile, 'utf8'));
  expect(appliedSha256).not.toBe(originalSha256);

  await page.getByRole('button', { name: 'Rollback applied changes' }).first().click();
  await expect.poll(() => rollbackDialogs.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await expect(page.getByText('Rollback succeeded · Automatic rescan complete · Fresh review ready.')).toBeVisible({ timeout: 120_000 });
  expect(digest(readFileSync(sourceFile, 'utf8'))).toBe(originalSha256);

  // 5. Audit: the owner-only store records Apply then Rollback for this source, and the project gained no configuration.
  const audit = JSON.parse(readFileSync(join(workspace, 'state', 'apply-audit-v1.json'), 'utf8')) as Array<{ type: string; path: string; projectRoot: string }>;
  const types = audit.filter(event => event.path === subject.source && event.projectRoot === project).map(event => event.type);
  expect(types).toEqual(expect.arrayContaining(['APPLIED', 'ROLLED_BACK']));
  expect(types.indexOf('APPLIED')).toBeLessThan(types.lastIndexOf('ROLLED_BACK'));
  expect(existsSync(join(project, 'rtl-preview.config.json'))).toBe(false);
});
