#!/usr/bin/env bun
/**
 * mcp-video-transcribe — MCP stdio server for local video transcription.
 *
 * One tool. Every request downloads the video's audio track and transcribes
 * it with a local Whisper Turbo model; caption tracks are never fetched.
 *
 * Env:
 *   YTDLP_BIN          — yt-dlp binary (default: .whisper venv, then ./yt-dlp, then PATH)
 *   WHISPER_TIMEOUT_MS — download + inference deadline, ms (default 2 hours)
 */

import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { runMcpStdioServer, textResult } from './mcp-stdio.mjs';
import { fetchTranscript, resolveTarget, resolveYtdlp } from './transcript.mjs';

/**
 * Resolve the caller's `url` to a fetchable video page URL, reusing the
 * transcript module's resolver (full URL for any yt-dlp-supported site,
 * or a bare YouTube video ID). Kept here so the progress notice names
 * the resolved target, not the raw input.
 */
function resolveUrl(input) {
  return resolveTarget(input);
}

function mmss(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatTranscript(entries) {
  const total = entries.length
    ? Math.floor(entries[entries.length - 1].offset / 1000 + entries[entries.length - 1].duration / 1000)
    : 0;
  const lines = entries.map((e) => `[${mmss(e.offset)}] ${e.text}`);
  const out = [
    `Transcript — ${entries.length} Whisper Turbo segments, ~${mmss(total * 1000)} long, language: ${entries.language || "detected automatically"}\nTranscription time: ${Number(entries.transcriptionSeconds).toFixed(1)}s (${entries.device || "unknown device"}; includes model loading and inference, excludes download)`,
    '',
    lines.join('\n'),
    '',
    '--- full text ---',
    entries.map((e) => e.text).join(' '),
  ].join('\n');
  return out;
}

const SERVER_NAME = 'video-transcribe';
const tools = {
  transcript: {
    description:
      `Transcribe a video page (YouTube, X/Twitter, or any ` +
      `other site yt-dlp supports) by downloading its audio and running a ` +
      `local Whisper Turbo speech-to-text model on it. ` +
      `The url is a full video page URL (a bare YouTube video ID also works). ` +
      `The spoken language is detected automatically. ` +
      `Inference takes seconds to minutes depending on length and hardware. ` +
      `If the audio download is rate-limited, do not immediately retry.`,
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Full video page URL (a bare YouTube video ID also works)',
        },
      },
      required: ['url'],
    },
    async handler({ url }, ctx) {
      const target = resolveUrl(url);
      ctx?.notify?.('notifications/started', { text: `downloading audio and transcribing ${target}` });
      const entries = await fetchTranscript(target, { signal: ctx?.signal });
      ctx?.notify?.('notifications/finished', { text: `${entries.length} Whisper Turbo segments` });
      const body = formatTranscript(entries);
      // A full copy on disk, so the transcript survives context compaction:
      // the agent (or user) can re-read or grep it later via file-io/bash.
      const filePath = `/tmp/${randomUUID()}.txt`;
      await writeFile(filePath, body + '\n', 'utf8');
      return textResult(`Full copy of transcript: ${filePath}\n\n${body}`);
    },
  },
};

process.stderr.write(
  `mcp-video-transcribe: name=${SERVER_NAME} root=${process.cwd()} yt-dlp=${resolveYtdlp()}\n`,
);

await runMcpStdioServer({ name: SERVER_NAME, version: '0.1.0', tools });
