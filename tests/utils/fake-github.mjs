// NOTE: a running fake GitHub, and what a person and an agent do with it: call its API, clone, push, open a pull request
import { INSTALLATION_ID, createGitHub } from '../homelab/fakes/github.mjs';
import { serveLocally } from '../homelab/fakes/server.mjs';
import { createSign, generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { tmpdir } from 'os';
import { join } from 'path';

export const REPOSITORY = 'forge-e2e/hello';
export const BRANCH = 'agent/a-ticket';
const APP_ID = '123456';
const TTL_SECONDS = 60;
const run = promisify(execFile);

export function createKeys() {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });

  return keys;
}

function encode(value) {
  const text = JSON.stringify(value);
  const encoded = Buffer.from(text).toString('base64url');

  return encoded;
}

export function createJwt(privateKey, appId = APP_ID) {
  const now = Date.now();
  const exp = Math.floor(now / 1_000) + TTL_SECONDS;
  const header = encode({ alg: 'RS256', typ: 'JWT' });
  const payload = encode({ iss: appId, exp });
  const unsigned = `${header}.${payload}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url');
  const jwt = `${unsigned}.${signature}`;

  return jwt;
}

export async function call({ url, token }, method, path, body, bearer = token) {
  const res = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${bearer}` }, body: body && JSON.stringify(body) });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : undefined;

  return { status: res.status, body: parsed };
}

// NOTE: with a home of its own, so no setting of this machine takes part
export async function git({ dir }, ...args) {
  const env = { PATH: process.env.PATH, HOME: dir, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
  const { stdout } = await run('git', args, { cwd: dir, env });
  const text = stdout.trim();

  return text;
}

export function remote({ url, token }, password = token) {
  const origin = url.replace('http://', `http://x-access-token:${password}@`);
  const address = `${origin}/${REPOSITORY}.git`;

  return address;
}

export async function startGitHub({ publicKey, privateKey }) {
  const log = [];
  const prefix = join(tmpdir(), 'fakes-');
  const dir = mkdtempSync(prefix);
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const keep = (entry) => log.push(entry);
  const { handle, root } = createGitHub({ appId: APP_ID, publicKey: pem, repository: REPOSITORY, log: keep });
  const server = await serveLocally(handle, keep);
  const url = `http://127.0.0.1:${server.address().port}`;
  const jwt = createJwt(privateKey);
  const { body } = await call({ url }, 'POST', `/app/installations/${INSTALLATION_ID}/access_tokens`, { permissions: { contents: 'write' } }, jwt);
  const github = { log, dir, root, server, url, handle, token: body.token };

  await git(github, 'config', '--global', 'user.name', 'test');
  await git(github, 'config', '--global', 'user.email', 'test@example.com');

  return github;
}

export function stopGitHub({ server, dir, root }) {
  server.close();
  server.closeAllConnections();
  for (const path of [dir, root]) rmSync(path, { recursive: true, force: true });
}

export async function pushFile(github, name) {
  const file = join(github.dir, 'hello', name);

  writeFileSync(file, 'Hello\n');
  await git(github, '-C', 'hello', 'add', name);
  await git(github, '-C', 'hello', 'commit', '--quiet', '-m', `feat: add ${name}`);
  await git(github, '-C', 'hello', 'push', '--quiet', 'origin', `HEAD:${BRANCH}`);

  const sha = await git(github, '-C', 'hello', 'rev-parse', 'HEAD');

  return sha;
}

export async function openDraft(github) {
  const url = remote(github);

  await git(github, 'clone', '--quiet', url, 'hello');

  const sha = await pushFile(github, 'hello.txt');
  const { status, body: pull } = await call(github, 'POST', `/repos/${REPOSITORY}/pulls`, { title: 'feat: hello', head: BRANCH, base: 'main', draft: true });

  return { sha, status, pull };
}

export async function ask(github, query, variables) {
  const answer = await call(github, 'POST', '/graphql', { query, variables });

  return answer;
}
