import { execFile, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection, type Socket } from 'node:net';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { testSandbox } from '../../devtools/testing/test-session.js';
import { clearInheritedSecretExports } from '../../packages/cli/standalone_bootstrap.js';
import { createNodeHost } from '../../packages/core/src/node-host.js';
import { parseGitHubIdentity } from './identity.js';
import { createGitHubVersionControl } from './vcs.js';

const exec = promisify(execFile);
const botEmail = '42+test-app[bot]@users.noreply.github.com';
const committerEmail = 'maintainer@example.invalid';
const fakeToken = 'ghs_integration_fixture';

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

async function startGitHttpsFixture(root: string, environment: NodeJS.ProcessEnv) {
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
  const authorizedRequests: Array<{ method: string | undefined; path: string | undefined }> = [];
  const https = createHttpsServer({ key: readFileSync(tlsKey), cert: readFileSync(ca) }, (request, response) => {
    if (request.headers.authorization !== expectedAuthorization) {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      return;
    }
    authorizedRequests.push({ method: request.method, path: request.url });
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
  root: string,
  repo: string,
  snapshot: NodeJS.ProcessEnv,
  signingPublicKey: string,
  jj: string,
  transport: Awaited<ReturnType<typeof startGitHttpsFixture>>,
): Promise<void> {
  const { env, authorizedRequests } = transport;
  const input = 'protocol=https\nhost=github.com\n\n';
  const fill = (configEnv: NodeJS.ProcessEnv) => {
    const result = spawnSync('git', ['credential', 'fill'], { cwd: root, env: configEnv, input, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return Object.fromEntries(
      result.stdout
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    );
  };
  expect(fill(env)).toMatchObject({ username: 'old-user', password: 'old-password' });
  const jjEnv = { ...env, ...snapshot };
  expect(fill(jjEnv)).toMatchObject({ username: 'x-access-token', password: fakeToken });
  const runJj = (args: string[]) => exec(jj, args, { cwd: repo, env: jjEnv, timeout: 10_000 });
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
  expect(authorizedRequests).toContainEqual({ method: 'POST', path: '/owner/repo.git/git-receive-pack' });
  const result = await exec('git', ['ls-remote', 'https://github.com/owner/repo.git'], {
    cwd: root,
    env: jjEnv,
    timeout: 5_000,
  });
  expect(result.stdout.trimEnd().split('\t')[1]).toBe('refs/heads/sprint');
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
}

function findJj(root: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const directory of env.PATH?.split(delimiter) ?? []) {
    if (!isAbsolute(directory) || basename(directory) === 'shims') continue;
    const candidate = join(directory, 'jj');
    if (!existsSync(candidate)) continue;
    const binary = realpathSync(candidate);
    if (basename(binary) === 'mise') continue;
    if (spawnSync(binary, ['--version'], { cwd: root, env, timeout: 1_000 }).status === 0) return binary;
  }
}

it('layers the real jj user scopes and pushes a signed GitHub-authored commit over HTTPS', async (context) => {
  const box = await testSandbox();
  const { root, cwd, home, runtimeDir } = box;
  const gh = box.write(
    'bin/gh',
    `#!/bin/sh
[ "$*" = 'auth git-credential get' ] || exit 1
while read -r line && [ -n "$line" ]; do :; done
printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"
`,
  );
  chmodSync(gh, 0o700);
  const environment = {
    PATH: `${dirname(gh)}${delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
    XDG_CONFIG_HOME: join(root, 'xdg'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'),
    TMPDIR: runtimeDir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    JJ_CONFIG: '/dev/null',
    LC_ALL: 'C',
  };
  const jj = findJj(root, environment);
  if (jj === undefined) return context.skip('jj executable unavailable');
  const authorConfig = box.write('human-jj.toml', '[user]\nname = "Human"\nemail = "human@example.invalid"\n');
  const scopedRepo = join(root, 'scope');
  mkdirSync(scopedRepo);
  for (const repo of [cwd, scopedRepo]) {
    await exec(jj, ['git', 'init'], { cwd: repo, env: { ...environment, JJ_CONFIG: authorConfig } });
  }
  const config = box.write('xdg/jj/config.toml', '[user]\nname = "Stock User"\nemail = "stock@example.invalid"\n');
  const scope = box.write(
    'xdg/jj/conf.d/scope.toml',
    `--when.repositories = [${JSON.stringify(realpathSync(scopedRepo))}]\n[user]\nemail = "work@example.invalid"\n`,
  );
  const transport = await startGitHttpsFixture(root, environment);
  onTestFinished(transport.close);
  const key = join(root, 'ssh-key');
  await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { cwd, env: environment });

  const node = createNodeHost();
  const env: NodeJS.ProcessEnv = { ...transport.env, JJ_CONFIG: undefined };
  const host = {
    ...node,
    cwd,
    homeDir: home,
    tmpDir: runtimeDir,
    env,
    run: (command: string, args: readonly string[], options: Parameters<typeof node.run>[2]) =>
      node.run(command === 'jj' ? jj : command, args, { ...options, env }),
  };
  const identity = parseGitHubIdentity({
    appId: 123,
    botUserId: 42,
    appSlug: 'test-app',
    privateKeyRef: '$APP_KEY',
    signingKeyRef: '$SSH_KEY',
    installationId: 901,
    committerName: 'Test Maintainer',
    committerEmail,
  });
  const { activateVersionControl } = createGitHubVersionControl(host);
  const dispose = await activateVersionControl(
    identity,
    readFileSync(key, 'utf8'),
    fakeToken,
    cwd,
    new AbortController().signal,
  );
  try {
    const { GIT_CONFIG_GLOBAL, JJ_CONFIG } = host.env;
    if (GIT_CONFIG_GLOBAL === undefined) throw new Error('Expected an active Git config');
    const overlay = join(dirname(GIT_CONFIG_GLOBAL), 'jj.toml');
    expect(JJ_CONFIG).toBe([config, overlay, dirname(scope)].join(delimiter));
    const scoped = await exec(jj, ['config', 'get', 'user.email'], { cwd: scopedRepo, env });
    expect(scoped.stdout.trim()).toBe('work@example.invalid');
    await proveSignedPush(root, cwd, env, readFileSync(`${key}.pub`, 'utf8'), jj, transport);
  } finally {
    dispose();
  }
});

it('uses the child profile’s jj defaults when the inherited overlay had no original path', async (context) => {
  const { root, cwd, home, write } = await testSandbox();
  const parentConfig = write('parent/jj/config.toml', '[user]\nemail = "parent@example.invalid"\n');
  const overlay = write('parent/overlay.toml', `[user]\nemail = "${botEmail}"\n`);
  write('child/jj/config.toml', '[user]\nemail = "child@example.invalid"\n');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: root,
    XDG_CONFIG_HOME: join(root, 'child'),
    JJ_CONFIG: [parentConfig, overlay].join(delimiter),
    SANDPIPER_GITHUB_EXPORTS: 'JJ_CONFIG',
    SANDPIPER_GITHUB_ORIGINALS: '{}',
  };
  const jj = findJj(root, env);
  if (jj === undefined) return context.skip('jj executable unavailable');
  const getEmail = async () => (await exec(jj, ['config', 'get', 'user.email'], { cwd, env })).stdout.trim();
  expect(await getEmail()).toBe(botEmail);

  clearInheritedSecretExports(env);

  expect(await getEmail()).toBe('child@example.invalid');
});
