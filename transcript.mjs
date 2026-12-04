#!/usr/bin/env bun
/**
 * Audio transcription for mcp-video-transcribe.
 *
 * Downloads a video's audio track with yt-dlp and transcribes it locally with
 * the installed Whisper Turbo model. Captions are deliberately not used:
 * sites rarely serve them (and rate-limit the requests that do), so every
 * transcript comes from the local model instead.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// AbortSignal makes Node reject before the child has necessarily exited.
// Wait for close, escalating to SIGKILL if a subprocess ignores SIGTERM.
async function execFileClosed(command, args, options) {
  const pending = execFileAsync(command, args, options);
  const child = pending.child;
  const closed = new Promise(resolve => child.once('close', resolve));
  let timer;
  const abort = () => { timer = setTimeout(() => child.kill('SIGKILL'), 250); };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try { return await pending; }
  catch (err) { await closed; throw err; }
  finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
}

const projectDir = dirname(fileURLToPath(import.meta.url));

const positiveMs = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const cacheMs = positiveMs('TRANSCRIPT_CACHE_MS', 30 * 60 * 1000);
const cooldownMs = positiveMs('TRANSCRIPT_COOLDOWN_MS', 5 * 60 * 1000);
const cache = new Map();
const inFlight = new Map();
const cooldowns = new Map();
const MAX_CACHE = 100;

function checkCooldown(url) {
  const origin = new URL(url).origin;
  const until = cooldowns.get(origin) || 0;
  if (until > Date.now()) throw new Error(`Download rate-limited; retry after ${new Date(until).toISOString()}. Do not retry immediately.`);
  cooldowns.delete(origin);
  return origin;
}

async function runYtdlp(args, url, deadline, signal) {
  const origin = checkCooldown(url);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Transcript request timed out.');
  try {
    return await execFileClosed(resolveYtdlp(), [
      '--no-update', '--retries', '0', '--fragment-retries', '0', '--extractor-retries', '0', ...args,
    ], { timeout: remaining, signal, maxBuffer: 10 * 1024 * 1024 });
  } catch (err) {
    if (signal?.aborted) throw new Error('Transcript request cancelled.');
    const detail = `${err?.stderr || ''} ${err?.stdout || ''} ${err?.message || ''}`;
    if (/\b429\b|too many requests/i.test(detail)) {
      cooldowns.set(origin, Date.now() + cooldownMs);
      throw new Error(`Audio download returned HTTP 429 (rate limited). Do not retry for ${Math.ceil(cooldownMs / 1000)} seconds.`);
    }
    if (err?.killed || Date.now() >= deadline) throw new Error('Transcript request timed out.');
    throw new Error(`Audio download failed: ${(err?.stderr || err?.message || String(err)).trim()}`);
  }
}

// A subscriber can stop waiting without cancelling another caller's request.
// If all subscribers leave, abort the underlying yt-dlp process.
function subscribe(entry, signal) {
  if (signal?.aborted) return Promise.reject(new Error('Transcript request cancelled.'));
  entry.users++;
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (fn, value) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      entry.users--;
      if (!entry.users && !entry.done) entry.controller.abort();
      fn(value);
    };
    const abort = () => {
      const error = new Error('Transcript request cancelled.');
      if (entry.users === 1 && !entry.done) {
        // Do not acknowledge the last cancellation until the child has exited
        // and temporary files have been removed.
        entry.controller.abort();
        entry.promise.then(() => finish(reject, error), () => finish(reject, error));
      } else finish(reject, error);
    };
    signal?.addEventListener('abort', abort, { once: true });
    entry.promise.then(v => finish(resolve, v), e => finish(reject, e));
    if (signal?.aborted) abort();
  });
}

/** yt-dlp resolution: env override → installed binary → bundled binary → PATH. */
const YTDLP_CANDIDATES = [
  process.env.YTDLP_BIN,
  join(process.env.WHISPER_HOME || join(projectDir, '.whisper'), 'venv', 'bin', 'yt-dlp'),
  join(projectDir, 'yt-dlp'),
];

export function resolveYtdlp() {
  for (const p of YTDLP_CANDIDATES) {
    if (p && existsSync(p)) return p;
  }
  for (const d of (process.env.PATH || '').split(':')) {
    const p = join(d, 'yt-dlp');
    if (existsSync(p)) return p;
  }
  return 'yt-dlp';
}

/**
 * Resolve a caller-supplied target to a fetchable video page URL.
 *
 * Accepts a full URL for any site yt-dlp supports (YouTube, X/Twitter,
 * …), a bare 11-character YouTube video ID, or a YouTube watch/shorts/
 * live/embed URL. Anything else is rejected loudly rather than fetched
 * as something it is not.
 */
export function resolveTarget(input) {
  const s = String(input || '').trim();
  if (!s) throw new Error('url is required');
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return `https://www.youtube.com/watch?v=${s}`;
  const m = s.match(/(?:youtu\.be\/|watch\?v=|v=|embed\/|live\/|shorts\/)([a-zA-Z0-9_-]{11})/);
  if (m) return `https://www.youtube.com/watch?v=${m[1]}`;
  throw new Error(`not a video URL or YouTube video ID: ${s}`);
}

/** Download the video's audio and transcribe it locally. */
export async function fetchTranscript(target, options = {}) {
  const url = resolveTarget(target);
  if (options.signal?.aborted) throw new Error('Transcript request cancelled.');
  const cached = cache.get(url);
  if (cached && cached.until > Date.now()) return cached.entries;
  if (cached) cache.delete(url);
  let entry = inFlight.get(url);
  if (entry?.controller.signal.aborted) { inFlight.delete(url); entry = undefined; }
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, users: 0, done: false, promise: null };
    const current = entry;
    entry.promise = transcribeAudio(url, controller.signal).then(entries => {
      if (!controller.signal.aborted) {
        cache.delete(url);
        cache.set(url, { entries, until: Date.now() + cacheMs });
        while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
      }
      return entries;
    }).finally(() => {
      current.done = true;
      if (inFlight.get(url) === current) inFlight.delete(url);
    });
    inFlight.set(url, entry);
  }
  return subscribe(entry, options.signal);
}

/** Download the audio once and transcribe it with the installed Whisper Turbo model. */
async function transcribeAudio(url, signal) {
  // Read per request so a host can change the budget without a restart.
  const deadline = Date.now() + positiveMs('WHISPER_TIMEOUT_MS', 2 * 60 * 60 * 1000);
  const home = process.env.WHISPER_HOME || join(projectDir, '.whisper');
  const python = process.env.WHISPER_PYTHON || join(home, 'venv', 'bin', 'python');
  const model = process.env.WHISPER_MODEL || join(home, 'model');
  if (!existsSync(python) || !existsSync(join(model, 'model.bin'))) {
    throw new Error('Whisper Turbo is not installed. Run ./scripts/install-whisper.sh.');
  }
  const dir = await mkdtemp(join(tmpdir(), 'yt-audio-'));
  try {
    const template = join(dir, 'audio.%(ext)s');
    await runYtdlp(['--no-playlist', '-f', 'bestaudio/best', '--output', template, '--', url], url, deadline, signal);
    const files = (await readdir(dir)).filter(name => name.startsWith('audio.') && !name.endsWith('.part') && !name.endsWith('.ytdl'));
    if (files.length !== 1) throw new Error('Audio download did not produce one audio file.');
    const audio = join(dir, files[0]);
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('Whisper Turbo transcription timed out.');
    // CTranslate2 needs CUDA library paths at process start, before Python
    // imports it. They live in this tool's venv, not another project's venv.
    const lib = join(home, 'venv', 'lib');
    let cudaPaths = [];
    try {
      const versions = (await readdir(lib)).filter(name => name.startsWith('python'));
      cudaPaths = versions.flatMap(v => ['cublas', 'cudnn'].map(n => join(lib, v, 'site-packages', 'nvidia', n, 'lib'))).filter(existsSync);
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const env = { ...process.env, LD_LIBRARY_PATH: [...cudaPaths, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
    let result;
    try {
      result = await execFileClosed(python, [join(projectDir, 'scripts', 'whisper-transcribe.py'), model, audio],
        { signal, timeout: left, maxBuffer: 10 * 1024 * 1024, env });
    } catch (err) {
      if (signal?.aborted) throw new Error('Transcript request cancelled.');
      if (err.killed || Date.now() >= deadline) throw new Error('Whisper Turbo transcription timed out.');
      throw new Error(`Whisper Turbo failed: ${(err.stderr || err.message || String(err)).trim()}`);
    }
    let output;
    try { output = JSON.parse(result.stdout); } catch { throw new Error('Whisper Turbo returned an invalid transcript.'); }
    const entries = output.entries;
    if (!Array.isArray(entries) || entries.length === 0 || entries.some(e => typeof e.text !== 'string' || !Number.isFinite(e.offset) || !Number.isFinite(e.duration))) {
      throw new Error('Whisper Turbo returned no usable transcript.');
    }
    Object.defineProperties(entries, {
      source: { value: 'whisper' },
      device: { value: output.device },
      transcriptionSeconds: { value: output.transcriptionSeconds },
      language: { value: output.language },
    });
    return entries;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
