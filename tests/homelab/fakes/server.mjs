// NOTE: what both fakes share: the HTTP(S) server, JSON answers and the log the test reads
import { createServer as createTlsServer } from 'https';
import { buffer } from 'stream/consumers';
import { createServer } from 'http';
import { readFileSync } from 'fs';

const HTTPS_PORT = 443;

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);

  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
}

export async function readJson(req) {
  const raw = await buffer(req);
  const body = raw.length ? JSON.parse(raw) : {};

  return body;
}

// NOTE: one JSON object per line, which scenario.mjs reads with "docker compose logs"; never log a token
export function logLine(entry) {
  const line = JSON.stringify(entry);

  console.log(line);
}

// NOTE: a bug in a fake must show up as a 500 in the log, not as a request that never ends
function answerWith(handle, log) {
  return async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      log({ method: req.method, path: req.url, failed: err.stack });
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { message: 'the fake failed: see its log' });
    }
  };
}

// NOTE: the server of a container, with the certificate run.sh made
export function serveTls(handle) {
  const { TLS_KEY, TLS_CERT } = process.env;
  const key = readFileSync(TLS_KEY);
  const cert = readFileSync(TLS_CERT);
  const listener = answerWith(handle, logLine);
  const server = createTlsServer({ key, cert }, listener);

  server.listen(HTTPS_PORT);
  process.on('SIGTERM', () => process.exit(0));
}

// NOTE: for the unit tests: plain HTTP on a free port
export async function serveLocally(handle, log) {
  const listener = answerWith(handle, log);
  const server = createServer(listener);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return server;
}
