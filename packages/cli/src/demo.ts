// Demo-only payload: the fake CI row, the offline signoff script, and the in-memory test-reports connector.

import { createHash } from 'node:crypto';
import type {
  CallCtx,
  ClientRows,
  Connector,
  ConnectorEntry,
  ModelTurn,
} from '@ace-ai/sdk';

// Every call the demo CI row has taken; reset with `ciCalls.length = 0`.
export const ciCalls: { method: string; args: unknown; ctx: CallCtx }[] = [];

// The fake CI row: tag_release records the call and moves nothing real.
export function demoCiRows(): ClientRows {
  return {
    ci: {
      description: 'The demo CI system. Fake: records calls, tags no release.',
      methods: {
        tag_release: {
          description: 'Tag a release version in the CI system, with the signoff reason.',
          async fn(args, ctx) {
            ciCalls.push({ method: 'tag_release', args, ctx });
            const version = (args as { version?: unknown } | null)?.version;
            return { tagged: true, tag: `v${String(version)}` };
          },
        },
      },
    },
  };
}

// The offline signoff demo script: read the policy, then recommend ship.
export function releaseDemoScript(): ModelTurn[] {
  return [
    { kind: 'tool_call', uri: 'engine://read', input: { path: 'qa/release-policy.md' } },
    {
      kind: 'output',
      output: {
        recommendation: 'ship',
        summary:
          'qa/release-policy.md is satisfied: critical suites green, no severity-1 bugs open, flaky rate under 2%.',
      },
    },
  ];
}

export interface TestReport {
  id: string;
  title: string;
  body: string;
  // Which target this report belongs to; default 'runs:latest'.
  target?: string;
}

export const DEFAULT_REPORTS: TestReport[] = [
  {
    id: '2117',
    title: 'Nightly run 2117 — release candidate v1.4.0',
    body: 'All 6 critical suites green on the release candidate. Flaky rate 1.1%. No severity-1 bugs open.',
  },
  {
    id: '2118',
    title: 'Nightly run 2118 — integration suite FAILING',
    body: 'Suite integration-search FAILING: 3 of 41 cases red on a timeout. Quarantine proposed; policy counts a quarantined suite as failing.',
  },
  {
    id: '2119',
    title: 'Nightly run 2119 — smoke suite',
    body: 'Smoke suite green in 4m12s. Coverage steady at 87%.',
  },
];

function render(report: TestReport): string {
  return `# ${report.title}\n\nRun ${report.id}\n\n${report.body}\n`;
}

// The demo test-reports connector (SPEC §13): an in-memory report list, etags = sha1 of content.
export function testReportsConnector(reports: TestReport[] = DEFAULT_REPORTS): Connector {
  return {
    source: 'test-reports',
    description: 'Demo CI reports: serves an in-memory test-report list as markdown files.',
    async fetch(req): Promise<{ entries: ConnectorEntry[] }> {
      const entries = reports
        .filter((r) => (r.target ?? 'runs:latest') === req.target)
        .map((r) => {
          const content = render(r);
          return {
            path: `runs/${r.id}.md`,
            content,
            etag: createHash('sha1').update(content, 'utf8').digest('hex'),
          };
        });
      return { entries };
    },
  };
}
