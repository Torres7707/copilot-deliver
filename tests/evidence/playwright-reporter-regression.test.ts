import { describe, expect, it } from 'vitest';
import { parsePlaywrightReportDocument } from '../../src/evidence/playwright-parser.js';

function builtInPayload(schemaVersion?: 2, includeViewportAnnotation = true): Record<string, unknown> {
  return {
    ...(schemaVersion === 2 ? { schemaVersion } : {}),
    config: {
      rootDir: '/repo',
      projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 900 } } }],
    },
    suites: [
      {
        title: 'tests/e2e',
        file: 'tests/e2e/order-export.spec.ts',
        specs: [
          {
            id: 'case-vp',
            title: 'viewport priority',
            file: 'tests/e2e/order-export.spec.ts',
            line: 10,
            column: 2,
            annotations: [
              { type: 'ac', description: 'AC-1' },
              ...(includeViewportAnnotation ? [{ type: 'viewport', description: '390x844' }] : []),
            ],
            tests: [
              {
                projectName: 'desktop',
                results: [{ status: 'passed', duration: 5, attachments: [] }],
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('Playwright JSON viewport provenance priority', () => {
  it('legacy Format B keeps viewport annotation priority over project config', () => {
    const parsed = parsePlaywrightReportDocument(builtInPayload(), 'pw.json');
    expect(parsed.legacy).toBe(true);
    expect(parsed.tests[0]).toMatchObject({ viewport: '390x844', viewportSource: 'annotation' });
  });

  it('legacy Format B does not invent viewport provenance from project config', () => {
    const parsed = parsePlaywrightReportDocument(builtInPayload(undefined, false), 'pw.json');
    expect(parsed.legacy).toBe(true);
    expect(parsed.tests[0]?.viewport).toBeUndefined();
    expect(parsed.tests[0]?.viewportSource).toBeUndefined();
  });

  it('v2 Format B prefers resolved project config viewport', () => {
    const parsed = parsePlaywrightReportDocument(builtInPayload(2), 'pw.json');
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.tests[0]).toMatchObject({
      viewport: '1440x900',
      viewportSource: 'project_config',
    });
  });
});
