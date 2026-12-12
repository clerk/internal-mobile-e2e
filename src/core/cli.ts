import { execFileSync } from 'node:child_process';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { run as defaultRunner } from './exec.ts';
import { takeAgent } from './agent.ts';
import { PLATFORM_CREDENTIAL_VARIABLES } from './launch.mjs';
import { redact } from '../../specs/support/secret.ts';
import { leaseLine } from './devices.ts';
import { RUNNER_LABEL } from './remote/protocol.ts';
import { count } from './state.ts';
import { createInstances } from './instances/instances.ts';
import { verbs, type Deps } from './verbs.ts';
import { openWorkspace, parseRunId } from './workspace.ts';
import {
  CLI_PLACEHOLDER,
  RETRYABLE,
  VerifyFailure,
  type BackendKind,
  type Command,
  type DoctorCheck,
  type HostAdapter,
  type Invocation,
  type MediaChoice,
  type Platform,
  type RunResult,
  type Shard,
  type Verb,
  type VerbResult,
} from './types.ts';

const VERBS: readonly Verb[] = ['doctor', 'up', 'run', 'screen', 'attach', 'down', 'settings'];

const USAGE_FIX = [
  '{cli} doctor [--platform p] [--backend auto|local|remote] [--live [--runner <label>]]',
  '{cli} up [--platform p] [--backend auto|local|remote] [--runner <label>] [--wait <seconds>]',
  '{cli} run <feature|feature/spec|path.e2e.ts>... | --all [--shard <n>/<total>] [--platform p] [--backend auto|local|remote] [--runner <label>] [--grep re] [--retries <n>] [--max-failures <n>] [--github-report] [--no-video] [--wait <seconds>]',
  '{cli} screen [--platform p] [--png]',
  '{cli} attach <run-id> --pr <n> --screenshot <label>... | --video [--before <run-id> [--new-screen <label>...]]',
  '{cli} down [--platform p] [--stale] [--dry-run]',
  '{cli} settings [<leaf prefix>...]',
  'every verb takes --json',
].join('; ');

const usage = (message: string) => new VerifyFailure('USAGE', message, USAGE_FIX);

const nothingToShow = () =>
  new VerifyFailure(
    'USAGE',
    '{cli} attach posts what you choose and nothing by default: screenshots show a still change such as wording, and the video shows behavior, movement or a flow',
    '{cli} attach <run-id> --pr <n> --screenshot <label> [--screenshot <label>]..., or {cli} attach <run-id> --pr <n> --video; add --before <run-id> to either when the change is to something that already exists',
  );

type FlagSpec = Readonly<Record<string, 'value' | 'bool' | 'list'>>;

const FLAGS: Readonly<Record<Verb, FlagSpec>> = {
  doctor: { platform: 'value', backend: 'value', runner: 'value', live: 'bool' },
  up: { platform: 'value', backend: 'value', runner: 'value', wait: 'value' },
  run: { platform: 'value', backend: 'value', runner: 'value', all: 'bool', shard: 'value', grep: 'value', retries: 'value', 'max-failures': 'value', 'github-report': 'bool', 'no-video': 'bool', wait: 'value' },
  screen: { platform: 'value', png: 'bool' },
  attach: { pr: 'value', screenshot: 'list', 'new-screen': 'list', video: 'bool', before: 'value' },
  down: { platform: 'value', stale: 'bool', 'dry-run': 'bool' },
  settings: {},
};

const LEAF_PREFIX = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

function platformFlag(value: string | undefined): Platform | undefined {
  if (value === undefined) return undefined;
  if (value === 'ios' || value === 'android') return value;
  throw usage(`--platform must be ios or android, not ${value}`);
}

function backendFlag(value: string | undefined): BackendKind | undefined {
  if (value === undefined || value === 'auto') return undefined;
  if (value === 'local' || value === 'remote') return value;
  throw usage(`--backend must be auto, local, or remote, not ${value}`);
}

function runnerFlag(value: string | undefined): string | undefined {
  if (value !== undefined && !RUNNER_LABEL.test(value)) throw usage(`--runner must be a runner label such as ubuntu-latest, not ${value}`);
  return value;
}

function positiveInt(flag: string, value: string | undefined, fallback: number | undefined): number {
  if (value === undefined) {
    if (fallback === undefined) throw usage(`--${flag} is required`);
    return fallback;
  }
  if (!/^\d+$/.test(value)) throw usage(`--${flag} must be a whole number, not ${value}`);
  return Number(value);
}

function shardFlag(value: string | undefined): Shard | undefined {
  if (value === undefined) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (match === null) throw usage(`--shard must be <index>/<total> such as 1/4, not ${value}`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) throw usage(`--shard must have 1 <= index <= total, not ${value}`);
  return { index, total };
}

export function parseArgv(argv: readonly string[]): Invocation {
  const [verbArg, ...rest] = argv;
  const verb = VERBS.find((v) => v === verbArg);
  if (verb === undefined) throw usage(verbArg === undefined ? 'no verb given' : `unknown verb ${verbArg}`);
  const spec = FLAGS[verb];
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const listed: { readonly name: string; readonly value: string }[] = [];
  const bools = new Set<string>();
  const positionals: string[] = [];
  let json = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (name === 'json' && inline === undefined) {
      json = true;
      continue;
    }
    const kind = spec[name];
    if (kind === undefined) throw usage(`{cli} ${verb} does not take --${name}`);
    if (kind === 'bool') {
      if (inline !== undefined) throw usage(`--${name} takes no value`);
      bools.add(name);
      continue;
    }
    const value = inline ?? rest[(i += 1)];
    if (value === undefined || value.startsWith('--')) throw usage(`--${name} needs a value`);
    if (kind === 'list') {
      lists.set(name, [...(lists.get(name) ?? []), value]);
      listed.push({ name, value });
    } else {
      if (values.has(name)) throw usage(`--${name} given twice`);
      values.set(name, value);
    }
  }
  const noPositionals = () => {
    if (positionals.length > 0) throw usage(`{cli} ${verb} takes no arguments, got ${positionals.join(' ')}`);
  };
  const platform = platformFlag(values.get('platform'));
  const backend = backendFlag(values.get('backend'));
  const runner = runnerFlag(values.get('runner'));
  const base = { ...(platform === undefined ? {} : { platform }), ...(backend === undefined ? {} : { backend }), ...(runner === undefined ? {} : { runner }) };

  let command: Command;
  switch (verb) {
    case 'doctor':
      noPositionals();
      if (runner !== undefined && !bools.has('live')) throw usage('--runner names the runner of the session that doctor --live starts; add --live or drop --runner');
      command = { verb, ...base, live: bools.has('live') };
      break;
    case 'up':
      noPositionals();
      command = { verb, ...base, waitSeconds: positiveInt('wait', values.get('wait'), 0) };
      break;
    case 'run': {
      const all = bools.has('all');
      if (all && positionals.length > 0) throw usage('pass selectors or --all, not both');
      if (!all && positionals.length === 0) throw usage('{cli} run needs a feature, feature/spec, path.e2e.ts, or --all');
      const shard = shardFlag(values.get('shard'));
      if (shard !== undefined && !all) throw usage('--shard splits the whole suite across runners, so it requires --all');
      const grep = values.get('grep');
      const retries = positiveInt('retries', values.get('retries'), 0);
      const maxFailures = values.has('max-failures') ? positiveInt('max-failures', values.get('max-failures'), undefined) : undefined;
      if (maxFailures === 0) throw usage('--max-failures must be 1 or more');
      command = {
        verb,
        ...base,
        selection: all ? { all: true } : { selectors: positionals },
        ...(shard === undefined ? {} : { shard }),
        ...(grep === undefined ? {} : { grep }),
        video: !bools.has('no-video'),
        retries,
        ...(maxFailures === undefined ? {} : { maxFailures }),
        githubReport: bools.has('github-report'),
        waitSeconds: positiveInt('wait', values.get('wait'), 0),
      };
      break;
    }
    case 'screen':
      noPositionals();
      command = { verb, ...(platform === undefined ? {} : { platform }), png: bools.has('png') };
      break;
    case 'attach': {
      if (positionals.length !== 1) throw usage('{cli} attach takes exactly one run id');
      const run = parseRunId(positionals[0]!);
      const pr = positiveInt('pr', values.get('pr'), undefined);
      const screenshots = listed.filter((flag) => flag.name === 'screenshot' || flag.name === 'new-screen').map((flag) => flag.value);
      const newScreens = lists.get('new-screen') ?? [];
      const video = bools.has('video');
      const before = values.get('before');
      if (screenshots.length === 0 && !video) throw nothingToShow();
      if (screenshots.length > 0 && video) throw usage('post one kind: --video for a change to behavior or a flow, --screenshot <label> for a still change');
      const twice = screenshots.find((label, at) => screenshots.indexOf(label) !== at);
      if (twice !== undefined) throw usage(`${twice} is given twice: pass each label once, as --screenshot <label>, or as --new-screen <label> for a screen the base branch does not have`);
      if (newScreens.length > 0 && before === undefined) throw usage('--new-screen <label> leaves the before of a new screen empty beside the before and after of the screens that exist, so it needs --before <run-id>; with no screen that exists, pass each label as --screenshot <label> and no --before');
      if (newScreens.length > 0 && newScreens.length === screenshots.length) throw usage('every label is a --new-screen, so there is no before to show: pass each as --screenshot <label> and drop --before');
      const media: MediaChoice = video ? { kind: 'video' } : { kind: 'screenshots', labels: screenshots, ...(newScreens.length === 0 ? {} : { newScreens }) };
      command = { verb, run, pr, media, before: before === undefined ? null : parseRunId(before) };
      break;
    }
    case 'down':
      noPositionals();
      command = { verb, ...(platform === undefined ? {} : { platform }), stale: bools.has('stale'), dryRun: bools.has('dry-run') };
      break;
    case 'settings': {
      const bad = positionals.find((prefix) => !LEAF_PREFIX.test(prefix));
      if (bad !== undefined) throw usage(`${bad} is not a dotted config leaf or prefix, such as auth_multi_factor or auth_multi_factor.required_for_sign_up`);
      command = { verb, prefixes: positionals };
      break;
    }
    default: {
      const exhaustive: never = verb;
      throw usage(`unknown verb ${String(exhaustive)}`);
    }
  }
  return { command, json };
}

export interface Output {
  result(value: VerbResult): void;
  failure(error: VerifyFailure): void;
  progress(line: string): void;
}

interface Sink {
  write(text: string): unknown;
}

const pad = (text: string, width: number) => text.padEnd(width);

function rel(packageDir: string, path: string): string {
  return relative(packageDir, path) || path;
}

function renderRun(result: RunResult, packageDir: string): string[] {
  const r = result.record;
  const lines: string[] = [];
  const width = Math.max(0, ...r.results.map((x) => x.spec.path.replace(/^specs\/(features\/)?/, '').length));
  for (const x of r.results) {
    const label = { passed: 'pass', failed: 'FAIL', skipped: 'skip', flaky: 'flaky', interrupted: 'INTR' }[x.status];
    const name = x.spec.path.replace(/^specs\/(features\/)?/, '');
    const tail = x.status === 'skipped' ? (x.skipReason ?? '') : `${x.seconds}s`;
    lines.push(`  ${pad(label, 5)} ${pad(name, width)}  ${x.title}  ${tail}`);
    if (x.error !== null) lines.push(`        ${x.status === 'flaky' ? `passed on attempt ${x.attempts}; the attempt before it failed: ` : ''}${x.error}`);
    if (x.failurePage !== null) lines.push(`        failure page  ${rel(packageDir, x.failurePage)}`);
    if (x.failureScreenshot !== null) lines.push(`        screenshot    ${rel(packageDir, x.failureScreenshot)}`);
  }
  const flaky = r.results.filter((x) => x.status === 'flaky').length;
  if (flaky > 0) lines.push(`flaky     ${count(flaky, 'test')} passed only on a retry, and the run does not fail for ${flaky === 1 ? 'it' : 'them'}`);
  lines.push(`evidence  ${rel(process.cwd(), result.dir)}`);
  if (r.videos.length > 0) lines.push(`  video        ${r.videos.map((v) => basename(v)).join(', ')}`);
  if (r.screenshots.length > 0) lines.push(`  screenshots  ${r.screenshots.map((s) => basename(s.path)).join(', ')}`);
  if (r.appLog !== null) lines.push(`  app log      ${basename(r.appLog)}`);
  if (r.tainted.length > 0) lines.push(`  TAINTED      ${r.tainted.map((t) => rel(result.dir, t)).join(', ')} (attach is blocked)`);
  lines.push(`next  ${isAbsolute(result.next) ? rel(process.cwd(), result.next) : result.next}`);
  return lines;
}

function render(value: VerbResult, packageDir: string): string[] {
  switch (value.verb) {
    case 'doctor': {
      const width = Math.max(...value.checks.map((c) => c.id.length));
      const label = (c: DoctorCheck) => (!c.ok ? 'FAIL' : c.state === 'warning' ? 'warn' : c.state === 'not-run' ? 'skip' : 'ok');
      return value.checks.flatMap((c) => [`${pad(label(c), 5)} ${pad(c.id, width)}  ${c.detail}`, ...(c.fix === undefined ? [] : [`      fix: ${c.fix}`])]);
    }
    case 'up':
      return value.leases.map(leaseLine);
    case 'run':
      return renderRun(value, packageDir);
    case 'screen': {
      const lines = [`screen  ${value.platform}  ${value.device}`];
      for (const node of value.nodes) {
        const label = node.name ?? node.text;
        if (label === null && node.testId === null) continue;
        lines.push(
          `${'  '.repeat(Math.min(node.depth, 8))}${pad(node.role, 10)} ${label === null ? '' : JSON.stringify(label)}${node.testId === null ? '' : `  id=${node.testId}`}${node.locator === null ? '' : `  ${node.locator}`}`,
        );
      }
      if (value.png !== null) lines.push(`png     ${rel(process.cwd(), value.png)}`);
      return lines;
    }
    case 'attach':
      if (value.via === 'gh') {
        const { comment } = value;
        return [
          `${value.alreadyPosted ? 'already posted' : 'posted'}  ${value.posted.map((p) => basename(p)).join(', ')}  in the description of ${value.prUrl}`,
          ...(comment === undefined ? [] : [comment.failure === null ? `commented  ${comment.body}` : `not commented  gh pr comment failed: ${comment.failure}. Post this comment on the PR yourself: ${comment.body}`]),
        ];
      }
      return [
        `handed off  ${value.handedOff.map((p) => basename(p)).join(', ')}  to the session's runner (${value.sessionRunUrl}), because ${value.because}`,
        `next        {cli} down ends the session; the verify-attach workflow then puts the evidence in the description of PR #${value.pr}`,
      ];
    case 'down':
      return [
        ...(value.dryRun
          ? [
              'dry run: nothing was changed',
              `would release  ${value.wouldRelease.map((l) => l.device).join(', ') || 'nothing'}`,
              `would delete   ${count(value.wouldDelete.length, 'application')}`,
              ...value.wouldDelete.map((target) => `  application   ${target.name}  (with every test user in it)`),
              stoppedLine('would stop     ', value.wouldStop),
            ]
          : [
              `released  ${value.released.map((l) => l.device).join(', ') || 'nothing'}`,
              `deleted   ${count(value.deletedApplications.length, 'application')}${value.deletedApplications.length === 0 ? '' : ` (${value.deletedApplications.map((a) => a.name).join(', ')}, with every test user in ${value.deletedApplications.length === 1 ? 'it' : 'them'})`}`,
              stoppedLine('stopped   ', value.stoppedProcesses),
            ]),
        `kept      ${count(value.keptRuns.length, 'run')} in .verify/runs/`,
      ];
    case 'settings': {
      const pending = value.pending === null ? 'what it is on is not recorded; the next run or up replaces it' : value.pending.length === 0 ? 'no change a test made is pending' : `${value.pending.length === 1 ? '1 leaf a test changed is' : `${value.pending.length} leaves a test changed are`} not restored yet; the next run or up restores them`;
      return [`settings  ${value.application.id} (${value.application.name})  ${pending}`, ...Object.entries(value.config).map(([leaf, setting]) => `${JSON.stringify(leaf)}: ${JSON.stringify(setting)},`)];
    }
    default: {
      const exhaustive: never = value;
      return [JSON.stringify(exhaustive)];
    }
  }
}

export function createOutput(json: boolean, packageDir: string, cli: string, stdout: Sink = process.stdout, stderr: Sink = process.stderr): Output {
  const text = (value: string) => redact(value).replaceAll(CLI_PLACEHOLDER, cli);
  return {
    result(value) {
      if (json) stdout.write(`${text(JSON.stringify({ ok: true, ...value }))}\n`);
      else stdout.write(`${text(render(value, packageDir).join('\n'))}\n`);
    },
    failure(error) {
      const body = { code: error.code, message: error.message, fix: error.fix, retryable: RETRYABLE.has(error.code) };
      if (json) stdout.write(`${text(JSON.stringify({ ok: false, error: body }))}\n`);
      else stderr.write(`${text(`error  ${error.code}  ${error.message}\n      fix: ${error.fix}`)}\n`);
    },
    progress(line) {
      if (!json) stderr.write(`${text(line)}\n`);
    },
  };
}

function stoppedLine(label: string, processes: readonly string[]): string {
  const daemon = processes.some((p) => p.startsWith('agent-device ')) ? '' : '; no agent-device daemon running';
  return `${label}${processes.join(', ') || 'nothing'}${daemon}`;
}

export function exitCodeFor(value: VerbResult): number {
  if (value.verb === 'doctor') return value.ok ? 0 : 3;
  if (value.verb === 'run') return value.record.results.some((r) => r.status === 'failed' || r.status === 'interrupted') ? 1 : 0;
  return 0;
}

export function takePlatformKey(env: NodeJS.ProcessEnv): Readonly<Record<string, string | undefined>> {
  const withKeys = { ...env };
  for (const name of PLATFORM_CREDENTIAL_VARIABLES) delete env[name];
  return withKeys;
}

export async function main(argv: readonly string[], host: HostAdapter, options: { readonly packageDir: string }): Promise<number> {
  const packageDir = resolve(options.packageDir);
  let invocation: Invocation;
  try {
    invocation = parseArgv(argv);
  } catch (error) {
    const failure = error instanceof VerifyFailure ? error : usage(String(error));
    createOutput(argv.includes('--json'), packageDir, host.cli).failure(failure);
    return 2;
  }
  const out = createOutput(invocation.json, packageDir, host.cli);
  try {
    const agent = takeAgent(process.env);
    const withPlatformKey = takePlatformKey(process.env);
    const worktree = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: packageDir, encoding: 'utf8' }).trim();
    const workspace = openWorkspace({ packageDir, worktree });
    const progress = (line: string) => out.progress(line);
    const deps: Deps = {
      host,
      workspace,
      runner: defaultRunner,
      env: process.env,
      progress,
      instances: createInstances({ workspace, env: withPlatformKey, runner: defaultRunner, progress }),
      agent,
    };
    const command = invocation.command;
    let result: VerbResult;
    switch (command.verb) {
      case 'doctor':
        result = await verbs.doctor(deps, command);
        break;
      case 'up':
        result = await verbs.up(deps, command);
        break;
      case 'run':
        result = await verbs.run(deps, command);
        break;
      case 'screen':
        result = await verbs.screen(deps, command);
        break;
      case 'attach':
        result = await verbs.attach(deps, command);
        break;
      case 'down':
        result = await verbs.down(deps, command);
        break;
      case 'settings':
        result = await verbs.settings(deps, command);
        break;
      default: {
        const exhaustive: never = command;
        throw usage(`unknown verb ${JSON.stringify(exhaustive)}`);
      }
    }
    out.result(result);
    return exitCodeFor(result);
  } catch (error) {
    const failure =
      error instanceof VerifyFailure ? error : new VerifyFailure('NOT_READY', (error as Error).message ?? String(error), 'run `{cli} doctor`, then retry');
    out.failure(failure);
    return failure.code === 'USAGE' ? 2 : 3;
  }
}
