import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { cleanAuth } from '../scripts/clean-auth.mjs';
import { botState, startBot, stopBot } from '../src/bot.js';

const execFileAsync = promisify(execFile);

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('cleanAuth removes auth_info and logged-out backups while keeping .env', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'wsb-clean-auth-'));
  try {
    await mkdir(path.join(workDir, 'auth_info'), { recursive: true });
    await writeFile(path.join(workDir, 'auth_info', 'creds.json'), '{}');
    await mkdir(path.join(workDir, 'auth_info.logged-out-20261123-192239'), {
      recursive: true,
    });
    await writeFile(path.join(workDir, '.env'), 'ALLOWED_GROUP_NAMES=Sticka\n');

    const result = await cleanAuth({ rootDir: workDir });

    assert.equal(existsSync(path.join(workDir, 'auth_info')), false);
    assert.equal(
      existsSync(path.join(workDir, 'auth_info.logged-out-20261123-192239')),
      false,
    );
    assert.equal(existsSync(path.join(workDir, '.env')), true);
    assert.deepEqual(result.removed.sort(), [
      'auth_info',
      'auth_info.logged-out-20261123-192239',
    ]);

    const secondRun = await cleanAuth({ rootDir: workDir });
    assert.deepEqual(secondRun.removed, []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('cleanAuth supports keepBackups and cleans stale .bot.pid', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'wsb-clean-keep-'));
  try {
    await mkdir(path.join(workDir, 'auth_info'), { recursive: true });
    await mkdir(path.join(workDir, 'auth_info.logged-out-123'), {
      recursive: true,
    });
    await writeFile(path.join(workDir, '.bot.pid'), '99999999\n');

    const result = await cleanAuth({ rootDir: workDir, keepBackups: true });

    assert.equal(result.stalePidRemoved, true);
    assert.equal(existsSync(path.join(workDir, '.bot.pid')), false);
    assert.equal(existsSync(path.join(workDir, 'auth_info')), false);
    assert.equal(
      existsSync(path.join(workDir, 'auth_info.logged-out-123')),
      true,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('cleanAuth blocks removal while bot PID is running unless force is true', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'wsb-clean-pid-'));
  const child = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', '--', 'src/index.js'],
    { stdio: 'ignore' },
  );

  try {
    await mkdir(path.join(workDir, 'auth_info'), { recursive: true });
    await writeFile(path.join(workDir, '.bot.pid'), `${child.pid}\n`);

    await assert.rejects(
      () => cleanAuth({ rootDir: workDir }),
      /Bot appears to be running/,
    );
    assert.equal(existsSync(path.join(workDir, 'auth_info')), true);

    const forced = await cleanAuth({ rootDir: workDir, force: true });
    assert.deepEqual(forced.removed, ['auth_info']);
    assert.equal(existsSync(path.join(workDir, 'auth_info')), false);
    assert.equal(existsSync(path.join(workDir, '.bot.pid')), true);
  } finally {
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('clean-auth CLI prints help and exits 0', async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    'scripts/clean-auth.mjs',
    '--help',
  ]);
  assert.match(stdout, /Usage: npm run clean-auth/);
});

test('stopBot closes active socket, prevents reconnect, and flushes pending auth writes', async () => {
  const credsWrite = createDeferred();
  const keyWrite = createDeferred();
  let saveCredsCalled = false;
  let keysSetCalled = false;
  let endCalled = 0;
  let socketCreateCount = 0;
  let capturedAuth = null;
  let capturedEv = null;

  await startBot({
    authDir: '/tmp/unused-auth-dir',
    fetchVersion: async () => ({ version: [2, 3000, 1057620564] }),
    useAuthState: async () => ({
      state: {
        creds: {},
        keys: {
          get: async () => ({}),
          set: async () => {
            keysSetCalled = true;
            await keyWrite.promise;
          },
        },
      },
      saveCreds: async () => {
        saveCredsCalled = true;
        await credsWrite.promise;
      },
    }),
    createSocket: (cfg) => {
      socketCreateCount += 1;
      capturedAuth = cfg.auth;
      capturedEv = new EventEmitter();
      return {
        ev: capturedEv,
        sendPresenceUpdate: async () => {},
        end: () => {
          endCalled += 1;
          capturedEv.emit('connection.update', {
            connection: 'close',
            lastDisconnect: { error: { output: { statusCode: 428 } } },
          });
        },
      };
    },
  });

  capturedEv.emit('connection.update', { connection: 'open' });
  assert.equal(botState.status, 'connected');

  capturedEv.emit('creds.update', {});
  const pendingKeyOp = capturedAuth.keys.set({ session: { '1': 'abc' } });

  let stopped = false;
  const stopPromise = stopBot({ timeoutMs: 2000 }).then(() => {
    stopped = true;
  });

  // Give microtasks a tick; stopBot must still be waiting on pending auth writes
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(saveCredsCalled, true);
  assert.equal(keysSetCalled, true);
  assert.equal(endCalled, 1);
  assert.equal(stopped, false);

  credsWrite.resolve();
  keyWrite.resolve();
  await pendingKeyOp;
  await stopPromise;

  assert.equal(stopped, true);
  assert.equal(botState.status, 'stopped');
  assert.equal(botState.qr, null);
  assert.equal(socketCreateCount, 1);
});

test('stopBot aborts in-flight startup before creating socket', async () => {
  const versionGate = createDeferred();
  let socketCreateCount = 0;

  const startPromise = startBot({
    authDir: '/tmp/unused-auth-dir',
    fetchVersion: () => versionGate.promise,
    useAuthState: async () => ({
      state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } },
      saveCreds: async () => {},
    }),
    createSocket: () => {
      socketCreateCount += 1;
      return { ev: new EventEmitter(), end: () => {} };
    },
  });

  const stopPromise = stopBot({ timeoutMs: 2000 });
  versionGate.resolve({ version: [2, 3000, 1057620564] });

  await Promise.all([startPromise, stopPromise]);
  assert.equal(socketCreateCount, 0);
  assert.equal(botState.status, 'stopped');
});

test('stopBot cancels pending reconnect timer and supports concurrent calls', async () => {
  let socketCreateCount = 0;
  let capturedEv = null;

  await startBot({
    authDir: '/tmp/unused-auth-dir',
    fetchVersion: async () => ({ version: [2, 3000, 1057620564] }),
    useAuthState: async () => ({
      state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } },
      saveCreds: async () => {},
    }),
    createSocket: () => {
      socketCreateCount += 1;
      capturedEv = new EventEmitter();
      return {
        ev: capturedEv,
        sendPresenceUpdate: async () => {},
        end: () => {},
      };
    },
  });

  // Trigger a recoverable close so reconnectTimer (3000ms) is armed
  capturedEv.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 408 } } },
  });
  assert.equal(botState.status, 'disconnected');

  await Promise.all([stopBot({ timeoutMs: 1000 }), stopBot({ timeoutMs: 1000 })]);
  assert.equal(botState.status, 'stopped');
  assert.equal(socketCreateCount, 1);
});
