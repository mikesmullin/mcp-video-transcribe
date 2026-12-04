import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectDir = dirname(fileURLToPath(import.meta.url)).replace(/[/\\]test$/, '');
const dir = await mkdtemp(join(tmpdir(), 'video-transcribe-'));
const bin = join(dir, 'fake-ytdlp');
const log = join(dir, 'calls');
process.env.YTDLP_BIN = bin;
process.env.MOCK_LOG = log;
process.env.TRANSCRIPT_COOLDOWN_MS = '30000';

// Stand-in for yt-dlp: records its argv, then writes the audio file the
// extractor asks for. MOCK_MODE picks the failure to simulate.
await writeFile(bin, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify(args) + '\\n');
const mode = process.env.MOCK_MODE;
if (mode === '429') { console.error('ERROR: HTTP Error 429: Too Many Requests'); process.exit(1); }
if (mode === 'failure') { console.error('network failure'); process.exit(1); }
function finish() {
  const base = args[args.indexOf('--output') + 1].replace(/%\\(ext\\)\\.[a-z0-9]+$/, '');
  if (mode === 'no-audio') return;
  if (mode === 'real') fs.copyFileSync(process.env.WHISPER_INTEGRATION_AUDIO, base + '.wav');
  else fs.writeFileSync(base + '.m4a', 'audio');
}
if (mode === 'delay') setTimeout(finish, Number(process.env.MOCK_DELAY || 200)); else finish();
`, { mode: 0o755 });

// Stand-in for the Whisper runtime: emits one segment instantly.
const modelDir = join(dir, 'model');
await mkdir(modelDir, { recursive: true });
await writeFile(join(modelDir, 'model.bin'), '');
const python = join(dir, 'fake-python');
await writeFile(python, `#!/usr/bin/env node
console.log(JSON.stringify({ entries: [{ text: 'spoken words', offset: 0, duration: 10000 }], device: 'cuda', language: 'en', transcriptionSeconds: 1.5 }))
`, { mode: 0o755 });
const { fetchTranscript, resolveTarget } = await import('../transcript.mjs');
after(() => rm(dir, { recursive: true, force: true }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function calls() {
  try { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); }
  catch { return []; }
}
// Every test runs against the fake runtime above; tests that need something
// else (no install, the real model) override it and restore via reset().
async function reset(mode) {
  process.env.MOCK_MODE = mode;
  process.env.WHISPER_MODEL = modelDir;
  process.env.WHISPER_PYTHON = python;
  await writeFile(log, '');
}
/** Directory the download was asked to write into. */
const downloadDir = (argv) => dirname(argv[argv.indexOf('--output') + 1]);

test('every request downloads audio once and transcribes it locally', async () => {
  await reset();
  const entries = await fetchTranscript('https://example.com/video');
  assert.equal(entries.source, 'whisper');
  assert.equal(entries.device, 'cuda');
  assert.deepEqual(entries.map((e) => e.text), ['spoken words']);
  const rows = await calls();
  assert.equal(rows.length, 1, 'one yt-dlp invocation, no caption probes');
  const argv = rows[0];
  for (const flag of ['--write-subs', '--write-auto-subs', '--sub-langs', '--list-subs']) {
    assert.ok(!argv.includes(flag), `never passes ${flag}`);
  }
  assert.ok(argv.includes('--no-playlist') && argv.includes('bestaudio/best'));
  assert.ok(argv.includes('--retries') && argv[argv.indexOf('--retries') + 1] === '0');
  assert.equal(argv[argv.length - 1], 'https://example.com/video');
  await assert.rejects(access(downloadDir(argv)), /ENOENT/, 'temporary audio is removed');
});

test('a bare YouTube id still resolves to a video page URL', async () => {
  await reset();
  assert.equal(resolveTarget('dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(resolveTarget('https://x.com/user/status/1'), 'https://x.com/user/status/1');
  await assert.rejects(() => fetchTranscript('not a url'), /not a video URL/);
  assert.equal((await calls()).length, 0);
});

test('a missing Whisper install fails loudly before any download', async () => {
  await reset();
  process.env.WHISPER_MODEL = join(dir, 'absent-model');
  process.env.WHISPER_PYTHON = join(dir, 'absent-python');
  try {
    await assert.rejects(fetchTranscript('https://uninstalled.example/video'), /install-whisper\.sh/);
    assert.equal((await calls()).length, 0);
  } finally { await reset(); }
});

test('a download that produces no audio file is reported', async () => {
  await reset('no-audio');
  await assert.rejects(fetchTranscript('https://silent.example/video'), /did not produce one audio file/);
  assert.equal((await calls()).length, 1);
});

test('a 429 stops immediately and cools down the origin', async () => {
  await reset('429');
  await assert.rejects(fetchTranscript('https://limited.example/video'), /Audio download returned HTTP 429.*Do not retry/);
  await assert.rejects(fetchTranscript('https://limited.example/other'), /rate-limited.*Do not retry immediately/);
  assert.equal((await calls()).length, 1);
});

test('other download errors are surfaced without retries', async () => {
  await reset('failure');
  await assert.rejects(fetchTranscript('https://failure.example/video'), /Audio download failed: network failure/);
  assert.equal((await calls()).length, 1);
});

test('concurrent identical requests share one download, later ones reuse the cache', async () => {
  await reset('delay');
  process.env.MOCK_DELAY = '200';
  const [a, b] = await Promise.all([
    fetchTranscript('https://shared.example/video'),
    fetchTranscript('https://shared.example/video'),
  ]);
  assert.deepEqual(a, b);
  await fetchTranscript('https://shared.example/video');
  assert.equal((await calls()).length, 1);
  delete process.env.MOCK_DELAY;
});

test('cancelling one subscriber preserves the shared download', async () => {
  await reset('delay');
  process.env.MOCK_DELAY = '200';
  const controller = new AbortController();
  const first = fetchTranscript('https://detach.example/video', { signal: controller.signal });
  const second = fetchTranscript('https://detach.example/video');
  controller.abort();
  await assert.rejects(first, /cancelled/);
  assert.equal((await second)[0].text, 'spoken words');
  assert.equal((await calls()).length, 1);
  delete process.env.MOCK_DELAY;
});

test('cancelling the only subscriber kills the download', async () => {
  await reset('delay');
  process.env.MOCK_DELAY = '500';
  const controller = new AbortController();
  const first = fetchTranscript('https://cancel.example/video', { signal: controller.signal });
  await sleep(50);
  controller.abort();
  await assert.rejects(first, /cancelled/);
  await sleep(150);
  assert.equal((await calls()).length, 1);
  delete process.env.MOCK_DELAY;
});

test('stop interrupts inference and removes the temporary audio', async () => {
  await reset();
  const marker = join(dir, 'marker');
  const slow = join(dir, 'slow-python');
  await writeFile(slow, `#!/usr/bin/env node
require('fs').writeFileSync(process.env.MOCK_MARKER, String(process.pid));
setInterval(() => {}, 1000)
`, { mode: 0o755 });
  process.env.MOCK_MARKER = marker;
  process.env.WHISPER_PYTHON = slow;
  try {
    const controller = new AbortController();
    const cancelled = assert.rejects(fetchTranscript('https://stop.example/video', { signal: controller.signal }), /cancelled/);
    for (let i = 0; i < 500 && !existsSync(marker); i++) await sleep(10);
    assert.ok(existsSync(marker), 'inference subprocess started');
    const pid = Number(await readFile(marker, 'utf8'));
    controller.abort();
    await cancelled;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    const argv = (await calls())[0];
    await assert.rejects(access(downloadDir(argv)), /ENOENT/);
  } finally { delete process.env.MOCK_MARKER; await reset(); }
});

test('the deadline covers the download and the inference', async () => {
  await reset('delay');
  process.env.WHISPER_TIMEOUT_MS = '300';
  process.env.MOCK_DELAY = '900';
  try {
    const start = Date.now();
    await assert.rejects(fetchTranscript('https://deadline.example/video'), /timed out/);
    assert.ok(Date.now() - start < 5000);
  } finally {
    delete process.env.WHISPER_TIMEOUT_MS;
    delete process.env.MOCK_DELAY;
    await reset();
  }
});

// --- MCP server surface -----------------------------------------------------

const spawnServer = () =>
  spawn('bun', ['server.mjs'], { cwd: projectDir, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });

async function mcp(request, { timeout = 20000 } = {}) {
  const { createInterface } = await import('node:readline');
  const child = spawnServer();
  const lines = createInterface({ input: child.stdout });
  try {
    const message = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server did not respond')), timeout);
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`server exited ${code}`)));
      lines.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.id === 1) { clearTimeout(timer); resolve(msg); }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, ...request }) + '\n');
    });
    return message;
  } finally {
    lines.close();
    child.kill();
  }
}

test('the server exposes only the transcription tool, with url as its only argument', async () => {
  await reset();
  const { result } = await mcp({ method: 'tools/list' });
  assert.deepEqual(result.tools.map((t) => t.name), ['transcript']);
  const [tool] = result.tools;
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['url']);
  assert.match(tool.description, /Whisper Turbo/);
  assert.doesNotMatch(tool.description, /caption|subtitle/i);
});

test('the tool returns timestamped segments and a full copy on disk', async () => {
  await reset();
  const { result } = await mcp({ method: 'tools/call', params: { name: 'transcript', arguments: { url: 'https://mcp.example/video' } } });
  assert.notEqual(result.isError, true);
  const [text] = result.content.map((c) => c.text);
  assert.match(text, /^Full copy of transcript: \/tmp\/.+\.txt\n\n/);
  assert.match(text, /Transcript — 1 Whisper Turbo segments, ~0:10 long, language: en/);
  assert.match(text, /Transcription time: 1\.5s \(cuda/);
  assert.match(text, /\[0:00\] spoken words/);
  assert.match(text, /--- full text ---\nspoken words/);
  assert.equal((await calls()).length, 1);
});

test('the tool reports a rate-limited download without retrying', async () => {
  await reset('429');
  const { result } = await mcp({ method: 'tools/call', params: { name: 'transcript', arguments: { url: 'https://mcp-limited.example/video' } } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Audio download returned HTTP 429.*Do not retry/);
  assert.equal((await calls()).length, 1);
});

test('real Whisper Turbo transcribes a downloaded audio file', {
  skip: !process.env.WHISPER_INTEGRATION_AUDIO
    || !existsSync(join(projectDir, '.whisper', 'venv', 'bin', 'python'))
    || !existsSync(join(projectDir, '.whisper', 'model', 'model.bin')),
  timeout: 600000,
}, async () => {
  await reset('real');
  process.env.WHISPER_MODEL = join(projectDir, '.whisper', 'model');
  process.env.WHISPER_PYTHON = join(projectDir, '.whisper', 'venv', 'bin', 'python');
  try {
    const entries = await fetchTranscript('https://integration.example/video');
    assert.equal(entries.source, 'whisper');
    assert.ok(entries.length > 0, 'at least one segment');
    assert.ok(entries.every((e) => e.text.trim() && Number.isFinite(e.offset) && Number.isFinite(e.duration)));
    assert.equal((await calls()).length, 1);
  } finally { await reset(); }
});
