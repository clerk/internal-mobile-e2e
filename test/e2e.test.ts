import '../testing/git-env.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { collectScreenshots, e2eOutputDir, parseE2EReport, planE2E, resolveSpecs, shardSpecs } from '../src/core/e2e.ts';
import type { EvidencePath, SpecRef } from '../src/core/types.ts';
import { SAMPLE_INPUTS } from '../testing/sample-inputs.ts';

function packageDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verify-specs-'));
  for (const file of ['specs/features/auth-start/opens.e2e.ts', 'specs/features/sign-up/request-code.e2e.ts', 'specs/explored/probe.e2e.ts', 'specs/fixtures.ts']) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), '');
  }
  return dir;
}

describe('resolveSpecs', () => {
  it('expands features, feature/spec, paths, and --all', () => {
    const dir = packageDir();
    assert.deepEqual(resolveSpecs(dir, { selectors: ['auth-start'] }), [{ kind: 'committed', path: 'specs/features/auth-start/opens.e2e.ts', feature: 'auth-start' }]);
    assert.deepEqual(resolveSpecs(dir, { selectors: ['sign-up/request-code'] }).map((s) => s.path), ['specs/features/sign-up/request-code.e2e.ts']);
    assert.deepEqual(resolveSpecs(dir, { selectors: ['specs/explored/probe.e2e.ts'] }, dir), [{ kind: 'explored', path: 'specs/explored/probe.e2e.ts', feature: null }]);
    assert.deepEqual(resolveSpecs(dir, { all: true }).map((s) => s.path), ['specs/features/auth-start/opens.e2e.ts', 'specs/features/sign-up/request-code.e2e.ts']);
  });

  it('lists every feature for an unknown selector', () => {
    assert.throws(() => resolveSpecs(packageDir(), { selectors: ['profile'] }), { code: 'NO_SPECS', message: 'no specs match profile', fix: /name a feature \(auth-start, sign-up\)/ });
  });
});

describe('shardSpecs', () => {
  const make = (name: string, tests: number) => ({
    spec: { kind: 'committed' as const, path: `specs/features/${name}.e2e.ts`, feature: null },
    source: Array.from({ length: tests }, (_, i) => `test('case ${i + 1}', async () => {});`).join('\n'),
  });

  it('partitions every spec into exactly one shard and balances test weight across shards', () => {
    const all = [make('a/heavy', 5), make('b/medium', 3), make('c/two', 2), make('d/one-a', 1), make('e/one-b', 1), make('f/one-c', 1), make('g/one-d', 1)];
    const shards = [1, 2, 3].map((index) => shardSpecs(all, { index, total: 3 }));
    const combined = shards.flatMap((items) => items.map((item) => item.spec.path)).sort();
    assert.deepEqual(combined, all.map((item) => item.spec.path).sort());
    const weights = shards.map((items) => items.reduce((sum, item) => sum + (item.source.match(/\btest\s*\(/g)?.length ?? 0), 0));
    assert.equal(Math.max(...weights) - Math.min(...weights) <= 1, true, `unbalanced shard weights: ${weights.join(', ')}`);
  });

  it('is deterministic and keeps each shard sorted by spec path', () => {
    const all = [make('z/one', 1), make('a/two', 2), make('m/three', 3), make('b/one', 1)];
    const first = shardSpecs(all, { index: 1, total: 2 }).map((item) => item.spec.path);
    const second = shardSpecs([...all].reverse(), { index: 1, total: 2 }).map((item) => item.spec.path);
    assert.deepEqual(first, second);
    assert.deepEqual(first, [...first].sort());
  });

  it('caps bucket allocation to the spec count so huge shard totals never throw and higher shards are empty', () => {
    const only = [make('a/only', 1)];
    assert.deepEqual(shardSpecs(only, { index: 1, total: 4_294_967_296 }).map((item) => item.spec.path), ['specs/features/a/only.e2e.ts']);
    assert.deepEqual(shardSpecs(only, { index: 2, total: 4_294_967_296 }), []);
    assert.deepEqual(shardSpecs([], { index: 1, total: 4_294_967_296 }), []);
  });

  it('breaks equal-weight ties by UTF-16 code unit order rather than host locale', () => {
    const all = [make('ä', 1), make('z', 1), make('a', 1)];
    // UTF-16 code units: 'a' (97) < 'z' (122) < 'ä' (228), so shard 1 gets 'a' and 'ä', shard 2 gets 'z'.
    assert.deepEqual(shardSpecs(all, { index: 1, total: 2 }).map((item) => item.spec.path), ['specs/features/a.e2e.ts', 'specs/features/ä.e2e.ts']);
    assert.deepEqual(shardSpecs(all, { index: 2, total: 2 }).map((item) => item.spec.path), ['specs/features/z.e2e.ts']);
  });
});

describe('planE2E', () => {
  it('passes selection flags through and points output inside the run', () => {
    const plan = planE2E(SAMPLE_INPUTS, [{ kind: 'committed', path: 'specs/features/a/b.e2e.ts', feature: null }], { verb: 'run', selection: { all: true }, grep: 'x', video: true, retries: 1, maxFailures: 5, githubReport: false, waitSeconds: 0 }, '/package', e2eOutputDir('/package/.verify/runs/r20261002-141210-7c1e' as EvidencePath));
    assert.deepEqual(plan.args, [
      'run', 'specs/features/a/b.e2e.ts', '--config', 'e2e.config.ts', '--target', 'ios',
      '--output', '.verify/runs/r20261002-141210-7c1e/e2e', '--reporter', 'list,markdown,junit', '--retries', '1',
      '--grep', 'x', '--max-failures', '5', '--pass-with-no-tests',
    ]);
    assert.deepEqual(plan.env, {
      CLERK_E2E_PLATFORM: 'ios',
      CLERK_E2E_DEVICE: 'FDF0CD9E-CF9E-42B6-AE3A-116A665F7EF3',
      CLERK_E2E_DEVICE_SESSION: 'verify-ios-abc',
      CLERK_PUBLISHABLE_KEY: 'pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk',
      CLERK_E2E_API_URL: 'http://127.0.0.1:4010/v1',
      CLERK_E2E_API_TOKEN_FILE: '/package/.verify/scratch/r/broker-token',
      CLERK_E2E_RUN_ID: 'r20261002-141210-7c1e',
      CLERK_E2E_EVIDENCE_MARKS: '/package/.verify/runs/r/evidence-marks.jsonl',
      AGENT_DEVICE_STATE_DIR: '/package/.verify/agent-device',
      E2E_TELEMETRY_DISABLED: '1',
    });
    const later = planE2E(SAMPLE_INPUTS, [], { verb: 'run', selection: { all: true }, video: true, retries: 0, githubReport: false, waitSeconds: 0 }, '/package', e2eOutputDir('/package/.verify/runs/r20261002-141210-7c1e' as EvidencePath));
    assert.equal(later.args[later.args.indexOf('--output') + 1], '.verify/runs/r20261002-141210-7c1e/e2e');
    assert.equal(later.args[later.args.indexOf('--retries') + 1], '0', 'e2e retries once by default when CI is set, so the run always says how many it wants');
    assert.equal(later.args.includes('--max-failures'), false, 'a run that names no limit runs every test');
    assert.equal(later.args.includes('--pass-with-no-tests'), true, 'an invocation with nothing left to run must not fail the run');
  });
});

describe('parseE2EReport', () => {
  const report = {
    schemaVersion: 'report-1',
    run: {
      results: [
        {
          id: 'aaaaaaaa11', kind: 'test', titlePath: ['opens'], file: 'specs/features/auth-start/opens.e2e.ts', platform: 'ios', tags: [], status: 'passed',
          attempts: [{ status: 'passed', durationMs: 9100, artifacts: [{ kind: 'screenshot', path: 'ios/x/attempt-0/screenshots/001-auth.png', producer: { kind: 'step', stepId: 's1' } }], steps: [{ id: 's1', api: 'app.screenshot', label: 'auth' }] }],
        },
        {
          id: 'bbbbbbbb22', kind: 'test', titlePath: ['completes'], file: 'specs/features/sign-up/complete.e2e.ts', platform: 'ios', tags: [], status: 'skipped',
          skip: { cause: 'filtered', reason: 'title does not match --grep' }, attempts: [],
        },
        {
          id: 'ffffffff66', kind: 'test', titlePath: ['ios-only screen'], file: 'specs/features/sign-up/request-code.e2e.ts', platform: 'android', tags: [], status: 'skipped',
          skip: { cause: 'platform-unavailable', reason: 'test declares platforms [ios]' }, attempts: [],
        },
        {
          id: 'dddddddd44', kind: 'test', titlePath: ['never ran'], file: 'specs/features/auth-start/opens.e2e.ts', platform: 'ios', tags: [], status: 'skipped',
          skip: { cause: 'infrastructure-unavailable', reason: 'the device could not be opened' }, attempts: [],
        },
        {
          id: 'cccccccc33', kind: 'test', titlePath: ['fails'], file: 'specs/explored/probe.e2e.ts', platform: 'ios', status: 'timed-out',
          attempts: [{ status: 'timed-out', durationMs: 5000, error: { message: 'expect.toBeVisible failed\nobserved: no node' }, failure: { screen: 'art-1', screenshot: 'art-2' }, artifacts: [{ id: 'art-1', kind: 'other', path: 'probe-fails-cccccccc33/attempt-0/screen.txt' }, { id: 'art-2', kind: 'screenshot', path: 'probe-fails-cccccccc33/attempt-0/screenshots/001-failure.png' }] }],
        },
      ],
    },
  };

  it('keeps the failed attempt of a test that passed on a retry: its error, its failure page, and its screenshot', () => {
    const dir = e2eOutputDir(mkdtempSync(join(tmpdir(), 'verify-report-')) as EvidencePath);
    mkdirSync(join(dir, 'results', 'opens-eeeeeeee55', 'attempt-0'), { recursive: true });
    writeFileSync(join(dir, 'results', 'opens-eeeeeeee55', 'trace.md'), '');
    writeFileSync(join(dir, 'results', 'opens-eeeeeeee55', 'attempt-0', 'screen.txt'), '');
    const attempt = (path: string) => ({ failure: { screen: 'screen', screenshot: 'shot' }, artifacts: [{ id: 'screen', kind: 'other', path: `${path}/screen.txt` }, { id: 'shot', kind: 'screenshot', path: `${path}/screenshots/001-failure.png` }] });
    const retried = (status: string, second: object) => ({
      schemaVersion: 'report-1',
      run: {
        results: [
          {
            id: 'eeeeeeee55', kind: 'test', titlePath: ['opens'], file: 'specs/features/auth-start/opens.e2e.ts', platform: 'ios', tags: [], status,
            attempts: [{ status: 'failed', durationMs: 4000, error: { message: 'tap failed\nthe runner session ended' }, ...attempt('opens-eeeeeeee55/attempt-0') }, { durationMs: 6000, ...second }],
          },
        ],
      },
    });

    const opens: readonly SpecRef[] = [{ kind: 'committed', path: 'specs/features/auth-start/opens.e2e.ts', feature: null }];
    const [flaky] = parseE2EReport(retried('flaky', { status: 'passed' }), opens, dir);
    assert.equal(flaky!.status, 'flaky');
    assert.equal(flaky!.attempts, 2);
    assert.equal(flaky!.seconds, 10);
    assert.equal(flaky!.error, 'tap failed; the runner session ended');
    assert.equal(flaky!.failurePage, join(dir, 'results', 'opens-eeeeeeee55', 'trace.md'));
    assert.equal(flaky!.failureScreen, join(dir, 'results', 'opens-eeeeeeee55/attempt-0/screen.txt'));
    assert.equal(flaky!.failureScreenshot, join(dir, 'results', 'opens-eeeeeeee55/attempt-0/screenshots/001-failure.png'));

    const [failed] = parseE2EReport(retried('failed', { status: 'failed', error: { message: 'tap failed again' }, ...attempt('opens-eeeeeeee55/attempt-1') }), opens, dir);
    assert.equal(failed!.status, 'failed');
    assert.equal(failed!.attempts, 2);
    assert.equal(failed!.error, 'tap failed again', 'a test that fails every attempt shows its last one');
    assert.equal(failed!.failureScreenshot, join(dir, 'results', 'opens-eeeeeeee55/attempt-1/screenshots/001-failure.png'));
  });

  it('maps statuses, skip reasons, errors, and failure pages, in the directory its invocation wrote to', () => {
    const run = mkdtempSync(join(tmpdir(), 'verify-report-')) as EvidencePath;
    const dir = e2eOutputDir(run);
    assert.equal(dir, join(run, 'e2e'));
    mkdirSync(join(dir, 'results', 'probe-fails-cccccccc33', 'attempt-0'), { recursive: true });
    writeFileSync(join(dir, 'results', 'probe-fails-cccccccc33', 'trace.md'), '');
    writeFileSync(join(dir, 'results', 'probe-fails-cccccccc33', 'attempt-0', 'screen.txt'), '');
    const results = parseE2EReport(report, ['specs/features/auth-start/opens.e2e.ts', 'specs/features/sign-up/complete.e2e.ts', 'specs/features/sign-up/request-code.e2e.ts', 'specs/explored/probe.e2e.ts'].map((path) => ({ kind: 'committed', path, feature: null })), dir);
    assert.deepEqual(results.map((r) => r.status), ['passed', 'skipped', 'skipped', 'failed', 'failed']);
    assert.equal(results[3]!.error, 'not run: infrastructure-unavailable the device could not be opened');
    assert.equal(results[0]!.seconds, 9.1);
    assert.equal(results[0]!.spec.feature, null);
    assert.equal(results[1]!.skipReason, 'filtered: title does not match --grep');
    assert.equal(results[1]!.skippedBy, null);
    assert.equal(results[2]!.skipReason, 'skipped: ios only', 'a platform-scoped spec is skipped, not failed');
    assert.equal(results[2]!.skippedBy, 'platform');
    assert.equal(results[4]!.error, 'expect.toBeVisible failed; observed: no node');
    assert.equal(results[4]!.failureScreen, join(dir, 'results', 'probe-fails-cccccccc33/attempt-0/screen.txt'));
    assert.equal(results[4]!.failureScreenshot, join(dir, 'results', 'probe-fails-cccccccc33/attempt-0/screenshots/001-failure.png'), 'the full path, never truncated');
    const selected = parseE2EReport(report, [{ kind: 'committed', path: 'specs/features/auth-start/opens.e2e.ts', feature: null }], dir);
    assert.deepEqual(selected.map((r) => r.spec.path), ['specs/features/auth-start/opens.e2e.ts', 'specs/features/auth-start/opens.e2e.ts'], 'files e2e lists but the run did not select are dropped');
    assert.equal(results[4]!.failurePage, join(dir, 'results', 'probe-fails-cccccccc33', 'trace.md'));
    assert.equal(results[0]!.failurePage, null, 'a passed test keeps a results directory but no trace page');
  });

  it('reports a test that --max-failures stopped before it started as failed and not run, never as passed or skipped', () => {
    const test = (id: string, file: string, rest: object) => ({ id, kind: 'test', titlePath: [id], file, platform: 'ios', tags: [], ...rest });
    const stopped = {
      schemaVersion: 'report-1',
      run: {
        results: [
          test('aaaaaaaa11', 'specs/features/auth-start/opens.e2e.ts', { status: 'failed', attempts: [{ status: 'failed', durationMs: 60_000, error: { message: 'the app did not show the "Sign in" button on the home' } }] }),
          test('bbbbbbbb22', 'specs/features/sign-up/complete.e2e.ts', { status: 'skipped', skip: { cause: 'failure-limit', reason: 'run stopped after 1 failure (--max-failures 1)' }, attempts: [] }),
        ],
      },
    };
    const specs = ['specs/features/auth-start/opens.e2e.ts', 'specs/features/sign-up/complete.e2e.ts'].map((path): SpecRef => ({ kind: 'committed', path, feature: null }));
    const results = parseE2EReport(stopped, specs, mkdtempSync(join(tmpdir(), 'verify-report-')) as EvidencePath);
    assert.deepEqual(
      results.map((r) => ({ status: r.status, attempts: r.attempts, error: r.error, skipReason: r.skipReason })),
      [
        { status: 'failed', attempts: 1, error: 'the app did not show the "Sign in" button on the home', skipReason: null },
        { status: 'failed', attempts: 0, error: 'not run: failure-limit run stopped after 1 failure (--max-failures 1)', skipReason: null },
      ],
    );
  });

  it('refuses a report of another schema', () => {
    assert.throws(() => parseE2EReport({ schemaVersion: 'report-2', run: { results: [] } }, [], '/x' as EvidencePath), { code: 'E2E_CRASHED' });
  });

  it('copies app.screenshot artifacts under their labels with the test that took each, replacing an earlier copy with the same label', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-shots-')) as EvidencePath;
    for (const bytes of ['first', 'second']) {
      mkdirSync(join(e2eOutputDir(dir), 'results', 'ios/x/attempt-0/screenshots'), { recursive: true });
      writeFileSync(join(e2eOutputDir(dir), 'results', 'ios/x/attempt-0/screenshots/001-auth.png'), bytes);
      assert.deepEqual(collectScreenshots(report, dir, e2eOutputDir(dir)), [{ label: 'auth', path: join(dir, 'screenshots', 'auth.png'), test: { spec: 'specs/features/auth-start/opens.e2e.ts', title: 'opens' } }]);
      assert.equal(readFileSync(join(dir, 'screenshots', 'auth.png'), 'utf8'), bytes);
    }
  });
});

describe('the spec files', () => {
  it('all sit under specs/features/ or specs/explored/, because run --all skips a spec anywhere else and says nothing', () => {
    const specs = join(import.meta.dirname, '..', 'specs');
    const stray = readdirSync(specs, { recursive: true, encoding: 'utf8' }).filter((path) => path.endsWith('.e2e.ts') && !/^(features|explored)\//.test(path));
    assert.deepEqual(stray, [], `run --all would skip specs/${stray.join(' and specs/')}: move it under specs/features/<feature>/ or specs/explored/`);
  });
});

