import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import test from 'node:test';
import vm from 'node:vm';
import { buildNodeHttp11RouterPayload, ensureNodeHttpRouter } from './node-http11-router.js';

const nodeRequire = createRequire(import.meta.url);

function restoreBuiltins(snapshot) {
  const http = nodeRequire('http');
  const https = nodeRequire('https');
  const http2 = nodeRequire('http2');
  http.request = snapshot.httpRequest;
  http.get = snapshot.httpGet;
  https.request = snapshot.httpsRequest;
  https.get = snapshot.httpsGet;
  http2.connect = snapshot.connect;
  nodeRequire('module').syncBuiltinESMExports();
}

function installRouter(initialRoutes) {
  const routesFile = { routes: initialRoutes, stamp: 1 };
  const http = nodeRequire('http');
  const https = nodeRequire('https');
  const http2 = nodeRequire('http2');
  const fs = nodeRequire('fs');
  const snapshot = {
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
    connect: http2.connect,
  };
  const upstream = [];
  http2.connect = function upstreamConnect(authority) {
    upstream.push(String(authority));
    const session = new (nodeRequire('events').EventEmitter)();
    session.closed = false;
    session.destroyed = false;
    session.connecting = false;
    session.alpnProtocol = 'h2';
    session.request = () => ({ on() {}, once() {}, end() {} });
    session.ref = () => session;
    session.unref = () => session;
    session.close = () => session;
    session.destroy = () => { session.destroyed = true; };
    process.nextTick(() => session.emit('connect', session));
    return session;
  };
  const payload = buildNodeHttp11RouterPayload({
    guardMarker: '__byokAgentHostUrlRewrite',
    processLabel: 'test',
  });
  const context = {
    console,
    process,
    Buffer,
    URL,
    setTimeout,
    clearTimeout,
    require(id) {
      if (id === 'fs') {
        return {
          readFileSync(file) {
            if (String(file).endsWith('routes.json')) return JSON.stringify(routesFile.routes);
            return fs.readFileSync(file);
          },
          statSync(file) {
            if (String(file).endsWith('routes.json')) return { mtimeMs: routesFile.stamp, size: 1 };
            return fs.statSync(file);
          },
          watchFile() {},
        };
      }
      return nodeRequire(id);
    },
  };
  context.globalThis = context;
  vm.runInNewContext(payload, context);
  return { snapshot, upstream, http2: nodeRequire('http2'), context, routesFile };
}

test('replaces router payloads from every older version', () => {
  const legacy = version => `/* BYOK-HTTP11-ROUTER-${version} */\nvar oldRouter${version}=1;\n/* BYOK-HTTP11-ROUTER-${version}-END */\n`;
  const source = `${legacy('V3')}${legacy('V2')}console.log("bundle");`;
  const options = { guardMarker: '__byokAgentHostUrlRewrite', processLabel: 'agent-host' };
  const upgraded = ensureNodeHttpRouter(source, options);
  assert.equal(upgraded.includes('BYOK-HTTP11-ROUTER-V3'), false);
  assert.equal(upgraded.includes('BYOK-HTTP11-ROUTER-V2'), false);
  assert.equal(upgraded.includes('console.log("bundle")'), true);
  assert.equal(upgraded.includes('_http2.connect=function'), true);
  assert.equal(upgraded.includes('globalThis.__byokRpcRouted=function'), true);
  assert.equal(ensureNodeHttpRouter(upgraded, options), upgraded);
});

test('exposes whitelist decisions and reloads routes before deciding', () => {
  const installed = installRouter({ server: { host: '127.0.0.1', port: 39831 }, redirect: [] });
  try {
    const routed = installed.context.__byokRpcRouted;
    assert.equal(routed('/agent.v1.AgentService/RunSSE'), false);

    installed.routesFile.routes = { server: { host: '127.0.0.1', port: 39831 }, redirect: ['agent.v1.AgentService/RunSSE'] };
    installed.routesFile.stamp = 2;
    assert.equal(routed('/agent.v1.AgentService/RunSSE'), true);
    assert.equal(routed('/aiserver.v1.InferenceService/RunInferenceSSE'), false);
  } finally {
    restoreBuiltins(installed.snapshot);
  }
});

test('bridges whitelisted HTTP/2 streams to the local server', async () => {
  const seen = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      seen.push({ url: request.url, body: Buffer.concat(chunks).toString() });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"bridged":true}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const installed = installRouter({
    server: { host: '127.0.0.1', port },
    redirect: ['agent.v1.AgentService'],
  });
  try {
    const session = installed.http2.connect('https://agentn.global.api5.cursor.sh');
    const request = session.request({
      ':method': 'POST',
      ':path': '/agent.v1.AgentService/RunSSE',
      'content-type': 'application/json',
    });
    const response = once(request, 'response');
    request.end('{"hello":1}');
    const [headers] = await response;
    const body = await new Promise((resolve, reject) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => resolve(Buffer.concat(chunks).toString()));
      request.on('error', reject);
    });
    assert.equal(headers[':status'], 200);
    assert.equal(body, '{"bridged":true}');
    assert.deepEqual(seen, [{ url: '/agent.v1.AgentService/RunSSE', body: '{"hello":1}' }]);
    assert.deepEqual(installed.upstream, []);

    installed.http2.connect('https://example.com');
    const passthrough = installed.http2.connect('https://api2.cursor.sh');
    passthrough.request({ ':method': 'GET', ':path': '/not-whitelisted' });
    assert.deepEqual(installed.upstream, [
      'https://example.com',
      'https://api2.cursor.sh',
    ]);
  } finally {
    server.close();
    restoreBuiltins(installed.snapshot);
  }
});
