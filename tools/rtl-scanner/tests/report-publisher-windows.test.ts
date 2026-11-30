import { it, expect } from 'vitest';
import { publishReports, type PublisherFs } from '../src/report-publisher.js';

// Windows is not a supported report-publication profile in this release. The refusal must name the documented
// token and say what to do; nothing may be written.
it('refuses report output on Windows with an actionable message and writes nothing', async () => {
  const touched: string[] = [];
  const refuse = async (path: string) => { touched.push(path); throw new Error('must not touch the filesystem'); };
  const fs: PublisherFs = { platform: 'win32', lstat: refuse, open: refuse as never, link: refuse as never, unlink: refuse as never };
  let error: Error | undefined;
  try { await publishReports('/repo', '/reports', 'json\n', 'md\n', fs); } catch (e) { error = e as Error; }
  expect(error?.message).toContain('unsupported platform/filesystem profile');
  expect(error?.message).toContain('macOS or Linux');
  expect(error?.message).toContain('Nothing was written');
  expect(touched).toEqual([]);
});
