import '../testing/git-env.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createOutput, exitCodeFor, parseArgv } from '../src/core/cli.ts';
import { Secret } from '../specs/support/secret.ts';
import { supportsNode } from '../src/core/launch.mjs';
import { VerifyFailure, type Command, type DoctorReport, type DownResult, type EvidencePath, type EvidenceRecord, type RunResult, type SettingsResult, type SpecResult } from '../src/core/types.ts';

function usageError(argv: readonly string[]): VerifyFailure {
  try {
    parseArgv(argv);
  } catch (error) {
    assert.ok(error instanceof VerifyFailure, `${argv.join(' ')} threw a non-VerifyFailure`);
    return error;
  }
  assert.fail(`${argv.join(' ')} parsed`);
}

describe('parseArgv', () => {
  it('parses every verb', () => {
    assert.deepEqual(parseArgv(['doctor']).command, { verb: 'doctor', live: false });
    assert.deepEqual(parseArgv(['doctor', '--platform', 'ios', '--backend', 'local']).command, { verb: 'doctor', platform: 'ios', backend: 'local', live: false });
    assert.deepEqual(parseArgv(['doctor', '--backend', 'remote', '--live', '--runner', 'ubuntu-latest']).command, { verb: 'doctor', backend: 'remote', runner: 'ubuntu-latest', live: true });
    assert.deepEqual(parseArgv(['up', '--backend', 'auto']).command, { verb: 'up', waitSeconds: 0 });
    assert.throws(() => parseArgv(['up', '--backend', 'elsewhere']), /auto, local, or remote/);
    assert.throws(() => parseArgv(['up', '--runner', 'bad label; rm']), /runner label/);
    assert.deepEqual(parseArgv(['up', '--wait', '300']).command, { verb: 'up', waitSeconds: 300 });
    assert.deepEqual(parseArgv(['up']).command, { verb: 'up', waitSeconds: 0 });
    assert.deepEqual(parseArgv(['run', 'auth-start', 'sign-up/request-code']).command, {
      verb: 'run',
      selection: { selectors: ['auth-start', 'sign-up/request-code'] },
      video: true,
      retries: 0,
      githubReport: false,
      waitSeconds: 0,
    });
    assert.deepEqual(parseArgv(['run', '--all', '--no-video', '--grep', 'profile']).command, {
      verb: 'run',
      selection: { all: true },
      grep: 'profile',
      video: false,
      retries: 0,
      githubReport: false,
      waitSeconds: 0,
    });
    assert.equal((parseArgv(['run', 'auth-start', '--wait', '300']).command as { waitSeconds: number }).waitSeconds, 300);
    assert.equal((parseArgv(['run', '--all', '--retries', '1']).command as Extract<Command, { verb: 'run' }>).retries, 1);
    assert.equal((parseArgv(['run', '--all', '--github-report']).command as Extract<Command, { verb: 'run' }>).githubReport, true);
    for (const bad of ['-1', 'once']) assert.throws(() => parseArgv(['run', '--all', '--retries', bad]), { code: 'USAGE' }, bad);
    assert.equal((parseArgv(['run', '--all', '--max-failures', '5']).command as Extract<Command, { verb: 'run' }>).maxFailures, 5);
    for (const bad of ['0', '-1', 'none']) assert.throws(() => parseArgv(['run', '--all', '--max-failures', bad]), { code: 'USAGE' }, bad);
    assert.deepEqual((parseArgv(['run', '--all', '--shard', '2/5']).command as Extract<Command, { verb: 'run' }>).shard, { index: 2, total: 5 });
    for (const bad of ['0/4', '5/4', '1/0', '1', 'a/b', '1/2/3']) assert.throws(() => parseArgv(['run', '--all', '--shard', bad]), { code: 'USAGE' }, bad);
    assert.throws(() => parseArgv(['run', 'auth-start', '--shard', '1/2']), { code: 'USAGE', message: /requires --all/ });
    assert.deepEqual(parseArgv(['screen', '--png']).command, { verb: 'screen', png: true });
    assert.deepEqual(parseArgv(['attach', 'r20261002-141210-7c1e', '--pr', '412', '--screenshot', 'a', '--screenshot=b']).command, {
      verb: 'attach',
      run: 'r20261002-141210-7c1e',
      pr: 412,
      media: { kind: 'screenshots', labels: ['a', 'b'] },
      before: null,
    });
    assert.deepEqual(parseArgv(['attach', 'r20261002-141210-7c1e', '--pr=7', '--video', '--before', 'r20261002-140000-0a1b']).command, {
      verb: 'attach',
      run: 'r20261002-141210-7c1e',
      pr: 7,
      media: { kind: 'video' },
      before: 'r20261002-140000-0a1b',
    });
    assert.deepEqual(parseArgv(['attach', 'r20261002-141210-7c1e', '--pr', '7', '--new-screen', 'update', '--screenshot', 'profile', '--before', 'r20261002-140000-0a1b']).command, {
      verb: 'attach',
      run: 'r20261002-141210-7c1e',
      pr: 7,
      media: { kind: 'screenshots', labels: ['update', 'profile'], newScreens: ['update'] },
      before: 'r20261002-140000-0a1b',
    });
    assert.deepEqual(parseArgv(['down', '--stale', '--dry-run']).command, { verb: 'down', stale: true, dryRun: true });
  });

  it('makes attach choose what to show, and says how to choose when it is given neither --screenshot nor --video', () => {
    const neither = usageError(['attach', 'r20261002-141210-7c1e', '--pr', '412']);
    assert.equal(neither.message, '{cli} attach posts what you choose and nothing by default: screenshots show a still change such as wording, and the video shows behavior, movement or a flow');
    assert.equal(
      neither.fix,
      '{cli} attach <run-id> --pr <n> --screenshot <label> [--screenshot <label>]..., or {cli} attach <run-id> --pr <n> --video; add --before <run-id> to either when the change is to something that already exists',
    );
    assert.equal(usageError(['attach', 'r20261002-141210-7c1e', '--pr', '412', '--before', 'r20261002-140000-0a1b']).message, neither.message);
  });

  it('posts one kind of evidence for a change, and refuses a video with screenshots, naming which kind fits which change', () => {
    assert.equal(
      usageError(['attach', 'r20261002-141210-7c1e', '--pr', '412', '--video', '--screenshot', 'a']).message,
      'post one kind: --video for a change to behavior or a flow, --screenshot <label> for a still change',
    );
    assert.throws(() => parseArgv(['attach', 'r20261002-141210-7c1e', '--pr', '412', '--video', '--screenshot', 'a', '--both']), { code: 'USAGE' });
  });

  it('takes --new-screen only beside --before and a --screenshot of a screen that exists, and each label once', () => {
    const run = ['attach', 'r20261002-141210-7c1e', '--pr', '412'];
    const before = ['--before', 'r20261002-140000-0a1b'];
    assert.equal(
      usageError([...run, '--screenshot', 'profile', '--new-screen', 'update']).message,
      '--new-screen <label> leaves the before of a new screen empty beside the before and after of the screens that exist, so it needs --before <run-id>; with no screen that exists, pass each label as --screenshot <label> and no --before',
    );
    assert.equal(usageError([...run, '--new-screen', 'update', ...before]).message, 'every label is a --new-screen, so there is no before to show: pass each as --screenshot <label> and drop --before');
    assert.equal(
      usageError([...run, '--screenshot', 'update', '--new-screen', 'update', ...before]).message,
      'update is given twice: pass each label once, as --screenshot <label>, or as --new-screen <label> for a screen the base branch does not have',
    );
    assert.equal(usageError([...run, '--video', '--new-screen', 'update', ...before]).message, 'post one kind: --video for a change to behavior or a flow, --screenshot <label> for a still change');
  });

  it('reads --json on every verb', () => {
    for (const argv of [['doctor'], ['up'], ['run', 'x'], ['screen'], ['attach', 'r20261002-141210-7c1e', '--pr', '1', '--video'], ['down']]) {
      assert.equal(parseArgv([...argv, '--json']).json, true, argv[0]);
      assert.equal(parseArgv(argv).json, false, argv[0]);
    }
  });

  it('refuses unknown verbs, flags, and malformed values with USAGE', () => {
    for (const argv of [
      [],
      ['frobnicate'],
      ['Doctor'],
      ['doctor', '--wait', '3'],
      ['doctor', '--backend', 'remote', '--runner', 'ubuntu-latest'],
      ['up', '--png'],
      ['run'],
      ['run', 'x', '--all'],
      ['run', 'x', '--video'],
      ['screen', 'extra'],
      ['attach', 'r20261002-141210-7c1e', '--video'],
      ['attach', 'not-a-run', '--pr', '1', '--video'],
      ['attach', 'r20261002-141210-7c1e', '--pr', 'abc', '--video'],
      ['attach', 'r20261002-141210-7c1e', '--pr', '1', '--video', '--before', 'the-run-before'],
      ['attach', 'r20261002-141210-7c1e', '--pr', '1', '--video=yes'],
      ['down', '--platform', 'windows'],
      ['up', '--backend', 'cloud'],
      ['up', '--wait'],
    ]) {
      assert.equal(usageError(argv).code, 'USAGE', argv.join(' '));
    }
  });
});

describe('Output', () => {
  it('masks every value a secret was used with, in human and JSON output', () => {
    const sk = new Secret('clerk-secret-key', 'sk_test_unitTestValue123456');
    sk.use('bapi-authorization', () => undefined);
    let written = '';
    const sink = { write: (text: string) => (written += text) };
    const human = createOutput(false, '/tmp', 'bin/control-x', sink, sink);
    human.progress('calling with sk_test_unitTestValue123456 now');
    human.failure(new VerifyFailure('NOT_READY', 'header was Bearer sk_test_unitTestValue123456', 'retry'));
    const json = createOutput(true, '/tmp', 'bin/control-x', sink, sink);
    json.failure(new VerifyFailure('NOT_READY', 'sk_test_unitTestValue123456', 'retry'));
    assert.ok(!written.includes('sk_test_unitTestValue123456'), written);
    assert.equal(written.match(/<redacted>/g)?.length, 3);
    assert.equal(String(sk), '<secret:clerk-secret-key>');
    assert.equal(JSON.stringify({ sk }), '{"sk":"<secret:clerk-secret-key>"}');
  });

  it('prints one envelope under --json and keeps progress off stdout', () => {
    let out = '';
    let err = '';
    const output = createOutput(true, '/tmp', 'bin/control-x', { write: (t: string) => (out += t) }, { write: (t: string) => (err += t) });
    const report: DoctorReport = { verb: 'doctor', ok: false, backend: { ios: 'local' }, checks: [{ id: 'build', ok: false, detail: 'none', fix: '{cli} up' }] };
    output.progress('building');
    output.result(report);
    assert.equal(err, '');
    const parsed = JSON.parse(out) as { ok: boolean; checks: unknown[] };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.checks.length, 1);
    assert.equal(exitCodeFor(report), 3);
  });
});

describe('run output', () => {
  const result = (status: SpecResult['status'], error: string): RunResult => ({
    verb: 'run',
    dir: '/tmp/runs/r20261002-141210-7c1e' as EvidencePath,
    next: 'next',
    record: {
      results: [
        { spec: { kind: 'committed', path: 'specs/features/auth-start/opens.e2e.ts', feature: null }, title: 'opens', platform: 'ios', status: 'passed', seconds: 5, attempts: 1, error: null, skipReason: null, skippedBy: null, tags: [], failurePage: null, failureScreen: null, failureScreenshot: null },
        { spec: { kind: 'committed', path: 'specs/features/sign-up/complete.e2e.ts', feature: null }, title: 'completes', platform: 'ios', status, seconds: 41.5, attempts: 2, error, skipReason: null, skippedBy: null, tags: [], failurePage: '/tmp/failures/complete.md' as EvidencePath, failureScreen: null, failureScreenshot: null },
      ],
      videos: [],
      screenshots: [],
      appLog: null,
      tainted: [],
    } as unknown as EvidenceRecord,
  });
  const printed = (value: RunResult): string => {
    let out = '';
    createOutput(false, '/tmp', 'bin/control-x', { write: (t: string) => (out += t) }, { write: () => {} }).result(value);
    return out;
  };

  it('prints a test that passed on a retry as flaky with the failed attempt, counts it, and does not fail the run', () => {
    const flaky = result('flaky', 'tap failed');
    const out = printed(flaky);
    assert.match(out, /^  flaky sign-up\/complete\.e2e\.ts +completes  41\.5s$/m);
    assert.match(out, /^ +passed on attempt 2; the attempt before it failed: tap failed$/m);
    assert.match(out, /^ +failure page  .*complete\.md$/m);
    assert.match(out, /^flaky     1 test passed only on a retry, and the run does not fail for it$/m);
    assert.doesNotMatch(out, /^  pass  sign-up/m);
    assert.equal(exitCodeFor(flaky), 0);
  });

  it('fails the run for a test that failed on every attempt', () => {
    const failed = result('failed', 'tap failed again');
    const out = printed(failed);
    assert.match(out, /^  FAIL  sign-up\/complete\.e2e\.ts +completes  41\.5s$/m);
    assert.match(out, /^ +tap failed again$/m);
    assert.doesNotMatch(out, /^flaky/m);
    assert.equal(exitCodeFor(failed), 1);
  });
});

describe('doctor output', () => {
  const report: DoctorReport = {
    verb: 'doctor',
    ok: true,
    backend: { ios: 'local' },
    checks: [
      { id: 'node', ok: true, detail: '24.15.0' },
      { id: 'gh-attach', ok: true, state: 'warning', detail: 'gh pr edit has no --attach', fix: 'install one that has' },
      { id: 'live-session', ok: true, state: 'not-run', detail: 'not run: needs --live' },
    ],
  };

  it('labels a warning and a check that was not run, and neither fails doctor', () => {
    let out = '';
    createOutput(false, '/tmp', 'bin/control-x', { write: (t: string) => (out += t) }, { write: () => true }).result(report);
    assert.deepEqual(out.trimEnd().split('\n'), ['ok    node          24.15.0', 'warn  gh-attach     gh pr edit has no --attach', '      fix: install one that has', 'skip  live-session  not run: needs --live']);
    assert.equal(exitCodeFor(report), 0);
  });

  it('carries the state of each check under --json', () => {
    let out = '';
    createOutput(true, '/tmp', 'bin/control-x', { write: (t: string) => (out += t) }, { write: () => true }).result(report);
    assert.deepEqual((JSON.parse(out) as DoctorReport).checks.map((c) => c.state ?? null), [null, 'warning', 'not-run']);
  });
});

describe('doctor node check', () => {
  it('accepts Node 24 from 24.8, which is the oldest 24 that the pinned e2e runs on', () => {
    assert.deepEqual(
      ['24.8.0', '24.15.0', '24.21.0'].map(supportsNode),
      [true, true, true],
    );
    assert.deepEqual(
      ['24.7.9', '24.0.0', '22.22.3', '25.0.0', '26.1.0'].map(supportsNode),
      [false, false, false, false, false],
    );
  });
});

describe('down output', () => {
  const text = (result: DownResult) => {
    let out = '';
    createOutput(false, '/tmp', 'bin/control-x', { write: (t: string) => (out += t) }, { write: () => true }).result(result);
    return out;
  };
  const render = (stoppedProcesses: readonly string[]) => text({ verb: 'down', dryRun: false, released: [], deletedApplications: [{ name: 'verify-throwaway-one' }], stoppedProcesses, keptRuns: [] });

  it('says a ledgered daemon had already exited instead of claiming none ran', () => {
    const out = render(['agent-device 4242 had already exited']);
    assert.match(out, /stopped   agent-device 4242 had already exited/);
    assert.doesNotMatch(out, /no agent-device daemon running/);
    assert.match(out, /deleted   1 application \(verify-throwaway-one, with every test user in it\)/);
  });

  it('names each application a dry run would delete', () => {
    const out = text({ verb: 'down', dryRun: true, wouldRelease: [], wouldDelete: [{ kind: 'application', name: 'verify-throwaway-one' }], wouldStop: [], keptRuns: [] });
    assert.match(out, /would delete   1 application\n  application   verify-throwaway-one  \(with every test user in it\)\n/);
  });

  it('says no daemon ran when the ledger had none', () => {
    assert.match(render([]), /stopped   nothing; no agent-device daemon running/);
  });
});

describe('settings output', () => {
  const RESULT: SettingsResult = {
    verb: 'settings',
    application: { id: 'app_2xY', name: 'verify-throwaway-until-20261102t1800z-1a2b3c4d' },
    pending: [],
    config: { 'auth_email.sign_in_strategies': ['email_code'], 'auth_multi_factor.required_for_sign_up': false, 'compliance.legal_consent.privacy_policy_url': null },
  };
  const text = (result: SettingsResult, json = false) => {
    let out = '';
    createOutput(json, '/tmp', 'bin/control-x', { write: (t: string) => (out += t) }, { write: () => true }).result(result);
    return out;
  };

  it('parses leaf prefixes and refuses anything that is not a dotted name', () => {
    assert.deepEqual(parseArgv(['settings']).command, { verb: 'settings', prefixes: [] });
    assert.deepEqual(parseArgv(['settings', 'auth_multi_factor', 'auth_email.sign_in_strategies', '--json']), { command: { verb: 'settings', prefixes: ['auth_multi_factor', 'auth_email.sign_in_strategies'] }, json: true });
    for (const bad of ['auth_multi_factor.', 'a b', '.x']) assert.throws(() => parseArgv(['settings', bad]), { code: 'USAGE' }, bad);
    assert.throws(() => parseArgv(['settings', '--platform', 'ios']), { code: 'USAGE' });
  });

  it('prints one line per leaf that pastes into config, under a line that names the application and what is pending', () => {
    assert.deepEqual(text(RESULT).trimEnd().split('\n'), [
      'settings  app_2xY (verify-throwaway-until-20261102t1800z-1a2b3c4d)  no change a test made is pending',
      '"auth_email.sign_in_strategies": ["email_code"],',
      '"auth_multi_factor.required_for_sign_up": false,',
      '"compliance.legal_consent.privacy_policy_url": null,',
    ]);
    assert.match(text({ ...RESULT, pending: ['a.b', 'c.d'] }), /  2 leaves a test changed are not restored yet; the next run or up restores them\n/);
    assert.match(text({ ...RESULT, pending: null }), /  what it is on is not recorded; the next run or up replaces it\n/);
    assert.deepEqual(JSON.parse(text(RESULT, true)), { ok: true, ...RESULT });
    assert.equal(exitCodeFor(RESULT), 0);
  });
});

describe('the CLI name', () => {
  it('prints fixes, usage, and next hints with the host command, never a built-in name', () => {
    let out = '';
    const sink = { write: (t: string) => (out += t) };
    const output = createOutput(false, '/tmp', 'tools/bin/control-acme', sink, sink);
    output.failure(usageError(['run']));
    output.failure(new VerifyFailure('NOT_READY', 'no device is leased', '{cli} up'));
    output.progress('wait    another {cli} run in this worktree is driving the device');
    assert.match(out, /fix: tools\/bin\/control-acme up/);
    assert.match(out, /tools\/bin\/control-acme run <feature/);
    assert.match(out, /another tools\/bin\/control-acme run in this worktree/);
    output.failure(usageError(['doctor', '--wait', '3']));
    output.failure(usageError(['screen', 'extra']));
    assert.match(out, /tools\/bin\/control-acme doctor does not take --wait/);
    assert.match(out, /tools\/bin\/control-acme screen takes no arguments, got extra/);
    assert.doesNotMatch(out, /\{cli\}/);
    let json = '';
    createOutput(true, '/tmp', 'control-acme', { write: (t: string) => (json += t) }, sink).failure(new VerifyFailure('NOT_READY', 'x', '{cli} doctor'));
    assert.equal((JSON.parse(json) as { error: { fix: string } }).error.fix, 'control-acme doctor');
  });
});
