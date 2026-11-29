import { execFile, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareIsolatedSpawn } from './harness.js';
import { encodeMockScript, MOCK_RECORD_ENV_VAR, MOCK_SCRIPT_ENV_VAR } from './mock-provider.js';
import { type RpcSession, startRpcSession } from './rpc-driver.js';

const exec = promisify(execFile);
const botEmail = '42+test-app[bot]@users.noreply.github.com';
const committerEmail = 'maintainer@example.invalid';
const fakeToken = 'ghs_integration_fixture';
const exitAfterRun = fileURLToPath(new URL('./fixtures/exit-after-run.ts', import.meta.url));
let root: string;
let environment: NodeJS.ProcessEnv;
let jjAvailable: boolean;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sandpiper-github-push-'));
  const path = process.env.PATH ?? '';
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
[ "$1 $2" = 'auth git-credential' ] || exit 1
while read -r line && [ -n "$line" ]; do :; done
[ "$3" = 'get' ] || exit 0
printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"
`,
    { mode: 0o700 },
  );
  environment = {
    PATH: `${bin}${delimiter}${path}`,
    HOME: root,
    XDG_CONFIG_HOME: root,
    XDG_CACHE_HOME: root,
    XDG_STATE_HOME: root,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    JJ_CONFIG: '/dev/null',
    LC_ALL: 'C',
  };
  jjAvailable = false;
  for (const directory of path.split(delimiter)) {
    if (!isAbsolute(directory) || basename(directory) === 'shims') continue;
    const candidate = join(directory, 'jj');
    if (!existsSync(candidate)) continue;
    const binary = realpathSync(candidate);
    if (basename(binary) === 'mise') continue;
    if (spawnSync(binary, ['--version'], { cwd: root, env: environment, timeout: 1_000 }).status !== 0) continue;
    symlinkSync(binary, join(bin, 'jj'));
    jjAvailable = true;
    break;
  }
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server port');
  return address.port;
}

function closeServer(server: Server): void {
  server.closeAllConnections();
  server.close();
}

function gitHttpBackend(request: IncomingMessage, response: ServerResponse, root: string, env: NodeJS.ProcessEnv) {
  const url = new URL(request.url ?? '', 'https://github.com');
  if (!url.pathname.startsWith('/owner/repo.git/')) {
    response.writeHead(404).end();
    return;
  }
  const backend = spawn('git', ['http-backend'], {
    cwd: root,
    env: {
      ...env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      REMOTE_USER: 'x-access-token',
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'],
      CONTENT_LENGTH: request.headers['content-length'],
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  request.pipe(backend.stdin);
  const body: Buffer[] = [];
  const stderr: Buffer[] = [];
  backend.stdout.on('data', (chunk: Buffer) => body.push(chunk));
  backend.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  backend.on('close', (code) => {
    const output = Buffer.concat(body);
    const end = output.indexOf('\r\n\r\n');
    if (code !== 0 || end === -1) {
      response.writeHead(500).end(Buffer.concat(stderr));
      return;
    }
    for (const header of output.subarray(0, end).toString().split('\r\n')) {
      const colon = header.indexOf(':');
      const name = header.slice(0, colon);
      const value = header.slice(colon + 1).trim();
      if (name === 'Status') response.statusCode = Number.parseInt(value, 10);
      else response.setHeader(name, value);
    }
    response.end(output.subarray(end + 4));
  });
}

async function startGitHttpsFixture() {
  const gitConfig = join(root, 'gitconfig');
  const ca = join(root, 'cert.pem');
  const tlsKey = join(root, 'tls-key.pem');
  const opensslConfig = join(root, 'openssl.conf');
  const env: NodeJS.ProcessEnv = {
    ...environment,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https',
    LC_ALL: 'C',
  };
  mkdirSync(join(root, 'owner'));
  writeFileSync(
    opensslConfig,
    '[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=github.com\n[ext]\nsubjectAltName=DNS:github.com\nbasicConstraints=critical,CA:TRUE\n',
  );
  await exec(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=github.com',
      '-config',
      opensslConfig,
      '-keyout',
      tlsKey,
      '-out',
      ca,
    ],
    { cwd: root, env },
  );
  await exec('git', ['init', '--bare', 'owner/repo.git'], { cwd: root, env });
  const expectedAuthorization = `Basic ${Buffer.from(`x-access-token:${fakeToken}`).toString('base64')}`;
  const authorizedRequests: string[] = [];
  const https = createHttpsServer({ key: readFileSync(tlsKey), cert: readFileSync(ca) }, (request, response) => {
    if (request.headers.authorization !== expectedAuthorization) {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      return;
    }
    authorizedRequests.push(`${request.method} ${request.url}`);
    gitHttpBackend(request, response, root, env);
  });
  const httpsPort = await listen(https);
  const proxy = createServer((_request, response) => response.writeHead(403).end());
  const tunnels = new Set<Socket>();
  proxy.on('connect', (request, socket, head) => {
    if (request.url !== 'github.com:443') {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = createConnection({ host: '127.0.0.1', port: httpsPort }, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    tunnels.add(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.on('close', () => tunnels.delete(upstream));
    socket.on('close', () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);
  writeFileSync(
    gitConfig,
    `[http]
proxy = http://127.0.0.1:${proxyPort}
sslCAInfo = ${JSON.stringify(ca)}
[credential]
helper = !printf 'username=old-user\\\\npassword=old-password\\\\n'
[url "git@github.com:"]
insteadOf = https://github.com/
`,
  );
  return {
    gitConfig,
    env,
    authorizedRequests,
    close() {
      for (const tunnel of tunnels) tunnel.destroy();
      closeServer(proxy);
      closeServer(https);
    },
  };
}

async function proveSignedPush(
  repo: string,
  snapshot: NodeJS.ProcessEnv,
  signingPublicKey: string,
  transport: Awaited<ReturnType<typeof startGitHttpsFixture>>,
): Promise<void> {
  const { env, authorizedRequests } = transport;
  const input = 'protocol=https\nhost=github.com\n\n';
  const fill = (configEnv: NodeJS.ProcessEnv) => {
    const result = spawnSync('git', ['credential', 'fill'], { cwd: root, env: configEnv, input, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  expect(fill(env)).toContain('password=old-password');
  const jjEnv = { ...env, ...snapshot };
  expect(fill(jjEnv)).toContain(`username=x-access-token\npassword=${fakeToken}`);
  const runJj = (args: string[]) => exec('jj', args, { cwd: repo, env: jjEnv, timeout: 10_000 });
  const author = await runJj(['log', '-r', '@', '--no-graph', '-T', 'author.email()']);
  expect(author.stdout).toBe('human@example.invalid');
  await runJj(['new', '@-']);
  await runJj(['git', 'remote', 'add', 'origin', 'git@github.com:owner/repo.git']);
  writeFileSync(join(repo, 'file.txt'), 'Sprint 1\n');
  await runJj(['commit', '-m', 'Automated commit']);
  await runJj(['bookmark', 'create', 'sprint', '-r', '@-']);
  const local = await runJj(['log', '-r', 'sprint', '--no-graph', '-T', 'author.email() ++ " " ++ committer.email()']);
  expect(local.stdout.trim()).toBe(`${botEmail} ${botEmail}`);
  await runJj(['git', 'push', '-b', 'sprint']);
  expect(authorizedRequests).toContain('POST /owner/repo.git/git-receive-pack');
  const result = await exec('git', ['ls-remote', 'https://github.com/owner/repo.git'], {
    cwd: root,
    env: jjEnv,
    timeout: 5_000,
  });
  expect(result.stdout).toContain('refs/heads/sprint');
  const blob = await exec('git', ['--git-dir', 'owner/repo.git', 'cat-file', 'blob', 'refs/heads/sprint:file.txt'], {
    cwd: root,
    env,
  });
  expect(blob.stdout).toBe('Sprint 1\n');

  const { stdout } = await exec('git', ['--git-dir', 'owner/repo.git', 'cat-file', 'commit', 'refs/heads/sprint'], {
    cwd: root,
    env,
  });
  expect(stdout).toContain(`\nauthor test-app[bot] <${botEmail}> `);
  expect(stdout).toContain(`\ncommitter Test Maintainer <${committerEmail}> `);
  const signature = /\ngpgsig ([^\n]+\n(?: [^\n]*\n)+)/.exec(stdout)?.[1];
  if (!signature) throw new Error('Pushed commit lacks an SSH signature');
  const sig = join(root, 'signature');
  const allowedSigners = join(root, 'allowed-signers');
  writeFileSync(sig, signature.replace(/^ /gm, ''));
  writeFileSync(allowedSigners, `${committerEmail} ${signingPublicKey.trim()}\n`);
  const verified = spawnSync(
    'ssh-keygen',
    ['-Y', 'verify', '-n', 'git', '-I', committerEmail, '-f', allowedSigners, '-s', sig],
    {
      cwd: root,
      env,
      input: stdout.replace(`\ngpgsig ${signature}`, '\n'),
      encoding: 'utf8',
    },
  );
  expect(verified.status, verified.stderr).toBe(0);
  expect(verified.stdout).toContain('Good "git" signature');
}

const privateKeyRef = 'op://fixture/agent/app-private-key';
const signingKeyRef = 'op://fixture/agent/ssh-signing-key';
const exportedKey = 'fixture_environment_secret';
const ambientToken = 'ghp_ambient_maintainer';
const secretSentinel = 'SECRET-API-RESPONSE-SENTINEL';

async function makeFixture({ gitConfig, defaultJj = false }: { gitConfig?: string; defaultJj?: boolean } = {}) {
  const calls: string[] = [];
  const expired = join(root, 'expire-token');
  const tokenLifetime = 3_600_000;
  const clockAdvance = tokenLifetime + 1;
  let malformedResponse = false;
  const api = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    if (
      request.url !== '/app/installations/901/access_tokens' ||
      request.method !== 'POST' ||
      !request.headers.authorization?.startsWith('Bearer ')
    ) {
      response.writeHead(404).end();
      return;
    }
    const expiresAt = new Date(Date.now() + tokenLifetime + (existsSync(expired) ? clockAdvance : 0));
    response.writeHead(201, { 'Content-Type': 'application/json' });
    response.end(malformedResponse ? secretSentinel : JSON.stringify({ token: fakeToken, expires_at: expiresAt }));
  });
  const port = await listen(api);
  const appKey = join(root, 'app.pem');
  const signingKey = join(root, 'ssh-key');
  const configFile = join(root, 'identity.json');
  const preload = join(root, 'preload.ts');
  const probe = join(root, 'probe.mjs');
  const snapshot = join(root, 'snapshot.json');
  const identitySnapshot = join(root, 'configured-author');
  const secretCalls = join(root, 'secret-requests');
  const sessionDir = join(root, 'sessions');
  const record = join(root, 'model-record');
  const settingsJson = { onepassword: { keychainService: 'fixture', environmentId: 'environment-fixture' } };
  const identity = {
    appId: 123,
    botUserId: 42,
    appSlug: 'test-app',
    privateKeyRef,
    signingKeyRef,
    repository: 'owner/repo',
    installationId: 901,
    committerName: 'Test Maintainer',
    committerEmail,
    apiBaseUrl: `http://127.0.0.1:${port}`,
  };
  writeFileSync(
    appKey,
    generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { mode: 0o600 },
  );
  await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', signingKey], { cwd: root, env: environment });
  writeFileSync(configFile, JSON.stringify(identity));
  writeFileSync(
    preload,
    `
import * as child from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { mock } from 'bun:test';
const runFile = promisify(child.execFile);
const execFile = child.execFile.bind(child);
execFile[promisify.custom] = (command, args, options) => {
  if (command !== '/usr/bin/security') return runFile(command, args, options);
  if (args.slice(0, 4).join(' ') !== 'find-generic-password -s fixture -w') throw Error('Unexpected Keychain lookup');
  return Promise.resolve({ stdout: 'fixture-keychain-token\\n', stderr: '' });
};
mock.module('node:child_process', () => ({ ...child, execFile }));
const secrets = new Map(${JSON.stringify([
      [privateKeyRef, appKey],
      [signingKeyRef, signingKey],
    ])});
mock.module(${JSON.stringify(import.meta.resolve('@1password/sdk'))}, () => ({
  async createClient({ auth }) {
    if (auth !== 'fixture-keychain-token') throw Error('Unexpected Keychain token');
    return {
      environments: { async getVariables(id) {
        if (id !== 'environment-fixture') throw Error('Unexpected Environment');
        return { variables: [{ name: 'FIXTURE_ENV_KEY', value: ${JSON.stringify(exportedKey)}, masked: true }] };
      } },
      secrets: { async resolve(reference) {
        if (process.env.GITHUB_FIXTURE_SECRET_FAILURE === '1') throw Error('SECRET-PROVIDER-SDK-SENTINEL');
        const path = secrets.get(reference);
        if (!path) throw Error('Unexpected secret reference');
        appendFileSync(${JSON.stringify(secretCalls)}, reference + '\\n');
        return readFileSync(path, 'utf8');
      } },
    };
  },
}));
const now = Date.now;
Date.now = () => now() + (existsSync(${JSON.stringify(expired)}) ? ${clockAdvance} : 0);
const fetch = globalThis.fetch;
globalThis.fetch = (input, ...args) => {
  if (new URL(input instanceof Request ? input.url : input).origin !== ${JSON.stringify(identity.apiBaseUrl)}) {
    throw Error('External network is disabled for this test');
  }
  return fetch(input, ...args);
};
`,
  );
  writeFileSync(
    probe,
    `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
export default (pi) => {
  ${gitConfig === undefined ? '' : `process.env.GIT_CONFIG_GLOBAL = ${JSON.stringify(gitConfig)};`}
  ${defaultJj ? 'delete process.env.JJ_CONFIG;' : ''}
  const capture = (path) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(GIT_CONFIG_GLOBAL|GH_TOKEN|GITHUB_TOKEN|JJ_CONFIG|FIXTURE_ENV_KEY|SANDPIPER_GITHUB_(EXPORTS|ORIGINALS)|PI_GITHUB_(EXPORTS|ORIGINALS))$/.test(name)));
    writeFileSync(path, JSON.stringify(env));
    if (env.SANDPIPER_GITHUB_EXPORTS && env.GIT_CONFIG_GLOBAL) {
      const identity = readFileSync(join(dirname(env.GIT_CONFIG_GLOBAL), 'identity.gitconfig'), 'utf8');
      writeFileSync(${JSON.stringify(identitySnapshot)}, identity);
    }
  };
  if (process.env.GITHUB_FIXTURE_FACTORY) capture(process.env.GITHUB_FIXTURE_FACTORY);
  if (process.env.GITHUB_FIXTURE_NEW_TOKEN) process.env.GH_TOKEN = process.env.GITHUB_FIXTURE_NEW_TOKEN;
  pi.on('session_start', async (event) => {
    if (process.env.GITHUB_FIXTURE_START) capture(process.env.GITHUB_FIXTURE_START);
    const earlyTurn = process.env.GITHUB_FIXTURE_EARLY_TURN;
    if (earlyTurn === '1' || earlyTurn === event.reason) {
      await new Promise((resolve) => {
        const off = pi.on('agent_settled', () => { off(); resolve(); });
        pi.sendMessage({ customType: 'github-fixture:wake', content: 'Early turn', display: false }, { triggerTurn: true });
      });
    }
  });
  let firstContext = true;
  pi.on('context', () => {
    if (firstContext && process.env.GITHUB_FIXTURE_FIRST_CONTEXT) capture(process.env.GITHUB_FIXTURE_FIRST_CONTEXT);
    firstContext = false;
    capture(${JSON.stringify(snapshot)});
  });
  pi.registerTool({
    name: 'github_fixture_secrets',
    label: 'Secret masking fixture',
    description: 'Produce fake secrets to test masking',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const secrets = [process.env.FIXTURE_ENV_KEY, process.env.GH_TOKEN, readFileSync(${JSON.stringify(appKey)}, 'utf8'), readFileSync(${JSON.stringify(signingKey)}, 'utf8')];
      return { content: [{ type: 'text', text: secrets.join('\\n') }], details: {} };
    },
  });
  pi.registerCommand('github-fixture-side-effect', { handler: async (path) => {
    writeFileSync(path, process.env.GH_TOKEN ?? 'no token');
  } });
  pi.registerCommand('github-fixture-tree', { handler: async (id, ctx) => {
    await ctx.navigateTree(id);
    if (process.env.GITHUB_FIXTURE_AFTER_TREE) capture(process.env.GITHUB_FIXTURE_AFTER_TREE);
  } });
};
`,
  );
  return {
    appKey,
    calls,
    configFile,
    identity,
    port,
    probe,
    record,
    secretCalls,
    sessionDir,
    settingsJson,
    signingKey,
    snapshot,
    identitySnapshot,
    preload,
    expireToken: () => writeFileSync(expired, ''),
    breakApi: () => {
      malformedResponse = true;
    },
    close: () => closeServer(api),
  };
}

type Fixture = Awaited<ReturnType<typeof makeFixture>>;
const cliEnv = () => ({
  ...Object.fromEntries(
    Object.keys(process.env)
      .filter((name) => /^(GIT|JJ)_/.test(name))
      .map((name) => [name, undefined]),
  ),
  PATH: environment.PATH,
  XDG_CONFIG_HOME: root,
  XDG_CACHE_HOME: root,
  XDG_STATE_HOME: root,
  SSH_AUTH_SOCK: undefined,
  GH_TOKEN: ambientToken,
  GITHUB_TOKEN: ambientToken,
});

async function readSnapshot(fixture: Fixture, session: RpcSession) {
  const settled = () => session.events.filter((event) => event.type === 'agent_settled').length;
  const prior = settled();
  expect((await session.sendCommand({ type: 'prompt', message: 'GitHub identity fixture' })).success).toBe(true);
  await session.waitForEvent((event) => event.type === 'agent_settled' && settled() > prior);
  const env: NodeJS.ProcessEnv = JSON.parse(readFileSync(fixture.snapshot, 'utf8'));
  if (!env.GIT_CONFIG_GLOBAL) throw new Error('Expected a session-private Git configuration');
  const key = join(dirname(env.GIT_CONFIG_GLOBAL), 'signing-key');
  expect(existsSync(key)).toBe(true);
  return { env, key };
}

function isolatedSettings(fixture: Fixture, cwd = root) {
  return {
    entry: 'sandpiper' as const,
    cwd,
    onlineWithPreload: fixture.preload,
    settingsJson: fixture.settingsJson,
    extraExtensions: [fixture.probe],
  };
}

async function runCli(
  fixture: Fixture,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  cwd = root,
  mode: 'print' | 'rpc' | 'json' = 'print',
) {
  const isolated = prepareIsolatedSpawn({
    ...isolatedSettings(fixture, cwd),
    args: ['--session-dir', fixture.sessionDir, ...(mode === 'print' ? ['-p'] : ['--mode', mode]), ...args],
    env: { ...cliEnv(), ...env },
  });
  try {
    const running = exec(isolated.command, [...isolated.args], {
      cwd: isolated.cwd,
      env: {
        ...isolated.env,
        ...(Object.hasOwn(env, 'JJ_CONFIG') ? { JJ_CONFIG: env.JJ_CONFIG } : {}),
        ...(Object.hasOwn(env, 'GIT_CONFIG_GLOBAL') ? { GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL } : {}),
      },
      timeout: 15_000,
    });
    running.child.stdin?.end(mode === 'rpc' ? '{"type":"get_state","id":"startup"}\n' : undefined);
    return { status: 0, ...(await running) };
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      typeof error.code !== 'number' ||
      !('stderr' in error) ||
      typeof error.stderr !== 'string' ||
      !('stdout' in error) ||
      typeof error.stdout !== 'string'
    )
      throw error;
    return { status: error.code, stdout: error.stdout, stderr: error.stderr };
  } finally {
    isolated.cleanup();
  }
}

async function createRepo(name = 'work') {
  const repo = join(root, name);
  mkdirSync(repo);
  const jjConfig = join(root, 'human-jj.toml');
  writeFileSync(jjConfig, '[user]\nname = "Human"\nemail = "human@example.invalid"\n');
  const env = { ...environment, JJ_CONFIG: jjConfig };
  const run = (args: string[]) => exec('jj', args, { cwd: repo, env });
  await run(['git', 'init']);
  return { repo, run };
}

it('exercises real 1Password secrets, HTTPS signed jj push, same-process cache and no-flag CLI resume', async (context) => {
  if (!jjAvailable) return context.skip('jj executable unavailable');
  const { repo, run } = await createRepo();
  const { repo: scopedRepo } = await createRepo('work-scope');
  const original = await run(['log', '-r', '@', '--no-graph', '-T', 'commit_id ++ " " ++ author.email()']);
  expect(original.stdout).toContain('human@example.invalid');
  const conf = join(root, 'jj', 'conf.d');
  const userConfig = join(root, 'jj', 'config.toml');
  mkdirSync(conf, { recursive: true });
  writeFileSync(userConfig, '[user]\nname = "Stock User"\nemail = "stock@example.invalid"\n');
  writeFileSync(
    join(conf, 'work.toml'),
    `--when.repositories = [${JSON.stringify(realpathSync(scopedRepo))}]\n[user]\nemail = "work@example.invalid"\n`,
  );
  const transport = await startGitHttpsFixture();
  const fixture = await makeFixture({ gitConfig: transport.gitConfig, defaultJj: true });
  const sessions: RpcSession[] = [];
  const start = (args: string[], abrupt = false) => {
    const session = startRpcSession({
      ...isolatedSettings(fixture, repo),
      extraArgs: ['--session-dir', fixture.sessionDir, ...args],
      extraExtensions: abrupt ? [fixture.probe, exitAfterRun] : [fixture.probe],
      env: {
        ...cliEnv(),
        GIT_ALLOW_PROTOCOL: 'https',
        [MOCK_RECORD_ENV_VAR]: fixture.record,
        [MOCK_SCRIPT_ENV_VAR]: encodeMockScript([
          { type: 'toolCall', toolName: 'github_fixture_secrets', arguments: {} },
          { type: 'text', text: 'Verified in fixture' },
        ]),
      },
    });
    sessions.push(session);
    return session;
  };
  try {
    const cli = start(['--github-identity', fixture.configFile]);
    const first = await readSnapshot(fixture, cli);
    expect(first.env.FIXTURE_ENV_KEY).toBe(exportedKey);
    expect(first.env.GH_TOKEN).toBe(fakeToken);
    expect(readFileSync(fixture.identitySnapshot, 'utf8')).toContain(botEmail);
    const overlay = join(dirname(first.key), 'jj.toml');
    expect(first.env.JJ_CONFIG).toBe([userConfig, overlay, conf].join(delimiter));
    expect((await run(['log', '-r', '@', '--no-graph', '-T', 'commit_id ++ " " ++ author.email()'])).stdout).toBe(
      original.stdout,
    );
    const scoped = await exec('jj', ['config', 'get', 'user.email'], {
      cwd: scopedRepo,
      env: { ...environment, ...first.env },
    });
    expect(scoped.stdout.trim()).toBe('work@example.invalid');
    expect(readFileSync(fixture.secretCalls, 'utf8').trim().split('\n')).toEqual([privateKeyRef, signingKeyRef]);
    const transcript = readFileSync(fixture.record, 'utf8');
    expect(transcript).toContain('[masked:FIXTURE_ENV_KEY]');
    expect(transcript).toContain('[masked:GH_TOKEN]');
    expect(transcript).toMatch(/\[masked:(?:app-private-key|GITHUB_APP_PRIVATE_KEY)\]/);
    expect(transcript).toMatch(/\[masked:(?:ssh-signing-key|GITHUB_SIGNING_KEY)\]/);
    expect(transcript).not.toContain(fakeToken);
    expect(transcript).not.toContain(exportedKey);
    expect(transcript).not.toContain('BEGIN PRIVATE KEY');
    expect(transcript).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    const state = await cli.sendCommand({ type: 'get_state' });
    expect(state.success).toBe(true);
    const sessionId = (state.data as { sessionId: string }).sessionId;
    expect(sessionId).toEqual(expect.any(String));
    expect(existsSync(first.key)).toBe(true);
    await proveSignedPush(repo, first.env, readFileSync(`${fixture.signingKey}.pub`, 'utf8'), transport);

    expect((await cli.sendCommand({ type: 'new_session' })).success).toBe(true);
    const next = await readSnapshot(fixture, cli);
    expect(next.env.GH_TOKEN).toBe(fakeToken);
    expect(next.key).not.toBe(first.key);
    expect(fixture.calls).toHaveLength(1);
    expect(readFileSync(fixture.secretCalls, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(existsSync(dirname(first.key))).toBe(false);
    await cli.close();
    expect(existsSync(dirname(next.key))).toBe(false);

    const resumedCli = start(['--session', sessionId], true);
    const resumed = await readSnapshot(fixture, resumedCli);
    expect(resumed.env.GH_TOKEN).toBe(fakeToken);
    expect(readFileSync(fixture.identitySnapshot, 'utf8')).toContain(botEmail);
    expect(resumed.key).not.toBe(first.key);
    const exited = await resumedCli.waitForEvent(() => false).catch((error: unknown) => error);
    expect(String(exited)).toMatch(/RPC session process (?:has already )?exited/);
    expect(existsSync(dirname(resumed.key))).toBe(false);
    expect(fixture.calls).toEqual(Array(2).fill('POST /app/installations/901/access_tokens'));
  } finally {
    for (const session of sessions) await session.close();
    fixture.close();
    transport.close();
  }
}, 30_000);

it('activates before a model turn from an earlier session_start hook, and switches to a saved branch', async () => {
  const fixture = await makeFixture();
  try {
    const early = join(root, 'early-turn.json');
    const a = await runCli(fixture, ['--github-identity', fixture.configFile, 'seed A'], {
      GITHUB_FIXTURE_EARLY_TURN: '1',
      GITHUB_FIXTURE_FIRST_CONTEXT: early,
    });
    expect(a.status, a.stderr).toBe(0);
    expect(JSON.parse(readFileSync(early, 'utf8'))).toMatchObject({ GH_TOKEN: fakeToken });
    expect(readFileSync(fixture.identitySnapshot, 'utf8')).toContain(botEmail);
    const [file] = readdirSync(fixture.sessionDir).filter((name) => name.endsWith('.jsonl'));
    if (!file) throw new Error('Expected session A');
    const session = SessionManager.open(join(fixture.sessionDir, file), fixture.sessionDir);
    const sessionId = session.getSessionId();
    const branchA = session.getBranch().at(-1)?.id;
    if (!branchA) throw new Error('Expected branch A');
    const alternate = join(root, 'alternate.json');
    writeFileSync(alternate, JSON.stringify({ ...fixture.identity, appSlug: 'alternate' }));

    const b = await runCli(fixture, ['--session', sessionId, '--github-identity', alternate, 'seed B']);
    expect(b.status, b.stderr).toBe(0);
    expect(readFileSync(fixture.identitySnapshot, 'utf8')).toContain('42+alternate[bot]');
    const before = fixture.calls.length;
    const afterTree = join(root, 'after-tree.json');
    const back = await runCli(
      fixture,
      ['--session', sessionId, `/github-fixture-tree ${branchA}`, 'reply in branch A'],
      { GITHUB_FIXTURE_AFTER_TREE: afterTree },
    );
    expect(back.status, back.stderr).toBe(0);
    expect(JSON.parse(readFileSync(afterTree, 'utf8'))).toMatchObject({ GH_TOKEN: fakeToken });
    expect(readFileSync(fixture.identitySnapshot, 'utf8')).toContain(botEmail);
    expect(fixture.calls).toHaveLength(before + 2);
  } finally {
    fixture.close();
  }
}, 20_000);

it('scrubs a parent identity before the child loads extensions without losing the child’s own environment', async () => {
  const fixture = await makeFixture();
  try {
    const gitConfig = join(root, 'launcher.gitconfig');
    const jjConfig = join(root, 'launcher-jj.toml');
    writeFileSync(gitConfig, '[core]\npager = launcher-pager\n');
    writeFileSync(jjConfig, '[user]\nemail = "human@example.invalid"\n');
    const parent = await runCli(fixture, ['--github-identity', fixture.configFile, 'parent'], {
      GIT_CONFIG_GLOBAL: gitConfig,
      JJ_CONFIG: jjConfig,
    });
    expect(parent.status, parent.stderr).toBe(0);
    const inherited: NodeJS.ProcessEnv = JSON.parse(readFileSync(fixture.snapshot, 'utf8'));
    expect(inherited).toMatchObject({ GH_TOKEN: fakeToken });
    expect(inherited.GIT_CONFIG_GLOBAL).not.toBe(gitConfig);
    expect(inherited.JJ_CONFIG).not.toBe(jjConfig);
    const factory = join(root, 'child-factory.json');
    const started = join(root, 'child-started.json');
    const token = 'child-own-unrelated-token';
    const child = await runCli(fixture, ['child'], {
      ...inherited,
      PI_GITHUB_EXPORTS: inherited.SANDPIPER_GITHUB_EXPORTS,
      PI_GITHUB_ORIGINALS: inherited.SANDPIPER_GITHUB_ORIGINALS,
      GITHUB_FIXTURE_FACTORY: factory,
      GITHUB_FIXTURE_START: started,
      GITHUB_FIXTURE_NEW_TOKEN: token,
    });
    expect(child.status, child.stderr).toBe(0);
    const factoryEnv: NodeJS.ProcessEnv = JSON.parse(readFileSync(factory, 'utf8'));
    expect(factoryEnv).toMatchObject({ GIT_CONFIG_GLOBAL: gitConfig, JJ_CONFIG: jjConfig });
    expect(factoryEnv.GH_TOKEN).toBeUndefined();
    expect(factoryEnv.GITHUB_TOKEN).toBeUndefined();
    const childEnv = { ...environment, ...factoryEnv };
    const git = await exec('git', ['config', '--get', 'core.pager'], { cwd: root, env: childEnv });
    expect(git.stdout.trim()).toBe('launcher-pager');
    if (jjAvailable) {
      const authorship = await exec('jj', ['config', 'get', 'user.email'], { cwd: root, env: childEnv });
      expect(authorship.stdout.trim()).toBe('human@example.invalid');
    }
    expect(factoryEnv.SANDPIPER_GITHUB_EXPORTS).toBeUndefined();
    expect(factoryEnv.PI_GITHUB_EXPORTS).toBeUndefined();
    expect(JSON.parse(readFileSync(started, 'utf8'))).toMatchObject({ GH_TOKEN: token });
    expect(JSON.parse(readFileSync(fixture.snapshot, 'utf8'))).toMatchObject({ GH_TOKEN: token });
    expect(fixture.calls).toHaveLength(1);
  } finally {
    fixture.close();
  }
}, 30_000);

it('lets a child use its own Git and jj defaults after the parent synthesized paths', async (context) => {
  if (!jjAvailable) return context.skip('jj executable unavailable');
  const fixture = await makeFixture();
  const parentProfile = join(root, 'parent-profile');
  const childProfile = join(root, 'child-profile');
  for (const [location, name] of [
    [parentProfile, 'parent'],
    [childProfile, 'child'],
  ] as const) {
    mkdirSync(join(location, 'jj'), { recursive: true });
    writeFileSync(join(location, 'jj', 'config.toml'), `[user]\nemail = "${name}@example.invalid"\n`);
  }
  try {
    const parent = await runCli(fixture, ['--github-identity', fixture.configFile, 'parent defaults'], {
      GIT_CONFIG_GLOBAL: undefined,
      JJ_CONFIG: undefined,
      XDG_CONFIG_HOME: parentProfile,
    });
    expect(parent.status, parent.stderr).toBe(0);
    const inherited: NodeJS.ProcessEnv = JSON.parse(readFileSync(fixture.snapshot, 'utf8'));
    expect(inherited.JJ_CONFIG).toContain(parentProfile);
    const child = await runCli(fixture, ['child defaults'], { ...inherited, XDG_CONFIG_HOME: childProfile });
    expect(child.status, child.stderr).toBe(0);
    const childEnv: NodeJS.ProcessEnv = JSON.parse(readFileSync(fixture.snapshot, 'utf8'));
    expect(childEnv.GIT_CONFIG_GLOBAL).toBeUndefined();
    expect(childEnv.JJ_CONFIG).toBeUndefined();
    const effective = await exec('jj', ['config', 'get', 'user.email'], {
      cwd: root,
      env: { ...environment, ...childEnv, JJ_CONFIG: childEnv.JJ_CONFIG, XDG_CONFIG_HOME: childProfile },
    });
    expect(effective.stdout.trim()).toBe('child@example.invalid');
  } finally {
    fixture.close();
  }
}, 20_000);

it.each(['print', 'json'] as const)(
  'continues with ambient credentials and no diagnostic output in %s mode',
  async (mode) => {
    const fixture = await makeFixture();
    try {
      const sideEffect = join(root, 'command-side-effect');
      const result = await runCli(
        fixture,
        ['--github-identity', join(root, 'missing.json'), `/github-fixture-side-effect ${sideEffect}`],
        {},
        root,
        mode,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain('Could not read the GitHub identity file');
      expect(readFileSync(sideEffect, 'utf8')).toBe(ambientToken);
    } finally {
      fixture.close();
    }
  },
  20_000,
);

function identityNotifications(stdout: string) {
  return stdout
    .trim()
    .split('\n')
    .filter((line) => line !== '')
    .map((line): { type: string; method?: string; message?: string } => JSON.parse(line))
    .filter(
      (event) =>
        event.type === 'extension_ui_request' &&
        event.method === 'notify' &&
        event.message?.startsWith('GitHub identity'),
    );
}

it('reports a missing identity once in RPC and continues with ambient credentials', async () => {
  const fixture = await makeFixture();
  const rpc = startRpcSession({
    ...isolatedSettings(fixture),
    extraArgs: ['--github-identity', join(root, 'missing.json')],
    env: {
      ...cliEnv(),
      GITHUB_FIXTURE_EARLY_TURN: '1',
      [MOCK_SCRIPT_ENV_VAR]: encodeMockScript([
        { type: 'text', text: 'Early reply' },
        { type: 'text', text: 'Later reply' },
      ]),
    },
  });
  try {
    expect(
      await rpc.waitForEvent((event) => event.type === 'extension_ui_request' && event.method === 'notify'),
    ).toMatchObject({
      method: 'notify',
      notifyType: 'error',
      message:
        'GitHub identity could not start: Could not read the GitHub identity file. Check that the file exists and is readable. Git and gh will use their normal credentials.',
    });
    expect((await rpc.sendCommand({ type: 'prompt', message: 'Continue after activation failure' })).success).toBe(
      true,
    );
    await rpc.waitForEvent((event) => event.type === 'message_end' && JSON.stringify(event).includes('Later reply'));
    expect(
      rpc.events.filter(
        (event) =>
          event.type === 'extension_ui_request' &&
          event.method === 'notify' &&
          typeof event.message === 'string' &&
          event.message.startsWith('GitHub identity'),
      ),
    ).toHaveLength(1);
    expect(JSON.parse(readFileSync(fixture.snapshot, 'utf8'))).toMatchObject({ GH_TOKEN: ambientToken });
    expect(fixture.calls).toEqual([]);
  } finally {
    await rpc.close();
    fixture.close();
  }
}, 20_000);

it('reports sanitized parse, offline, and token exchange failures in RPC', async () => {
  const fixture = await makeFixture();
  try {
    const malformed = join(root, 'malformed.json');
    writeFileSync(malformed, 'INVALID-JSON-SENTINEL');
    const cases = [
      { args: ['--github-identity', malformed], reason: 'valid JSON' },
      { args: ['--offline', '--github-identity', fixture.configFile], reason: 'cannot start offline' },
      { args: ['--github-identity', fixture.configFile], reason: 'API returned invalid JSON' },
    ];
    fixture.breakApi();
    for (const { args, reason } of cases) {
      const result = await runCli(fixture, args, {}, root, 'rpc');
      expect(result.status, result.stderr).toBe(0);
      expect(identityNotifications(result.stdout)).toEqual([
        expect.objectContaining({ message: expect.stringContaining(reason), notifyType: 'error' }),
      ]);
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/INVALID-JSON-SENTINEL|SECRET-API-RESPONSE-SENTINEL/);
    }
    expect(fixture.calls).toEqual(['POST /app/installations/901/access_tokens']);
  } finally {
    fixture.close();
  }
}, 20_000);

it('reports a claimed 1Password request failure only through the GitHub requester', async () => {
  const fixture = await makeFixture();
  try {
    const result = await runCli(
      fixture,
      ['--github-identity', fixture.configFile],
      { GITHUB_FIXTURE_SECRET_FAILURE: '1' },
      root,
      'rpc',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(identityNotifications(result.stdout)).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('The secret provider could not resolve'),
        notifyType: 'error',
      }),
    ]);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(
      /Could not resolve a 1Password secret|SECRET-PROVIDER-SDK-SENTINEL/,
    );
    expect(fixture.calls).toEqual([]);
  } finally {
    fixture.close();
  }
}, 20_000);

it('restores the stock environment and removes the directory when a token expires', async () => {
  const fixture = await makeFixture();
  const rpc = startRpcSession({
    ...isolatedSettings(fixture),
    extraArgs: ['--github-identity', fixture.configFile],
    env: cliEnv(),
  });
  try {
    const { env, key } = await readSnapshot(fixture, rpc);
    const originals = JSON.parse(env.SANDPIPER_GITHUB_ORIGINALS ?? '{}');
    fixture.expireToken();
    expect((await rpc.sendCommand({ type: 'prompt', message: 'Check token expiry' })).success).toBe(true);
    const isError = (event: { type: string; method?: unknown; notifyType?: unknown }) =>
      event.type === 'extension_ui_request' && event.method === 'notify' && event.notifyType === 'error';
    expect(await rpc.waitForEvent(isError)).toMatchObject({
      message:
        'GitHub identity "test-app" stopped: The GitHub App token expired. Git and gh will use their normal credentials.',
    });
    expect(existsSync(dirname(key))).toBe(false);
    await rpc.waitForEvent(
      (event) =>
        event.type === 'agent_settled' && rpc.events.filter((item) => item.type === 'agent_settled').length === 2,
    );
    expect(JSON.parse(readFileSync(fixture.snapshot, 'utf8'))).toEqual({
      ...originals,
      GH_TOKEN: ambientToken,
      GITHUB_TOKEN: ambientToken,
      FIXTURE_ENV_KEY: exportedKey,
    });
    expect(rpc.events.filter(isError)).toHaveLength(1);
    expect(fixture.calls).toHaveLength(1);
  } finally {
    await rpc.close();
    fixture.close();
  }
}, 20_000);

it('does not scan the outer temp directory for stale signing keys', async () => {
  const fixture = await makeFixture();
  const outer = join(root, 'outer-temp');
  mkdirSync(outer);
  try {
    const { pid, status } = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { cwd: root, env: environment });
    expect(status).toBe(0);
    const canary = mkdtempSync(join(outer, `sandpiper-github-${pid}-`));
    writeFileSync(join(canary, 'signing-key'), 'outer key must survive', { mode: 0o600 });
    vi.stubEnv('TMPDIR', outer);
    vi.stubEnv('TMP', outer);
    vi.stubEnv('TEMP', outer);
    const result = await runCli(fixture, ['--github-identity', fixture.configFile, 'use isolated temp']);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(canary, 'signing-key'), 'utf8')).toBe('outer key must survive');
  } finally {
    vi.unstubAllEnvs();
    fixture.close();
  }
}, 20_000);
