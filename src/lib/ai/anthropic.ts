/**
 * Adaptor Anthropic API (Claude) untuk Gari AI. HANYA dipakai Netlify Function (server);
 * tidak ada modul aplikasi (frontend) yang mengimpornya, jadi SDK tidak masuk bundel siswa.
 * Modul ini tidak membaca kunci API: klien SDK dibuat di netlify/functions/mediator.mts.
 * Prompt pedagogis (RMT, Cognitive Load) tetap dari ./prompt.ts tanpa perubahan.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { Prompt } from './prompt';

/**
 * Claude Sonnet 5.5 — Sonnet terbaru di tabel "Latest models" (https://platform.claude.com/docs/en/about-claude/models/overview,
 * diperiksa 02-12-2026; pensiun tidak sebelum 28-09-2027) dan ada di tipe `Model` SDK @anthropic-ai/sdk 1.16.0.
 * Bukan `claude-sonnet-5` (Claude Sonnet 5, model sebelumnya). Bisa diganti lewat env ANTHROPIC_MODEL.
 */
export const ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-5-5';

/** Fallback sisi server jika model menolak (refusal): API memilih model cadangan sendiri. */
export const ANTHROPIC_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Batas token keluaran; thinking ikut terhitung. Panjang balasan tetap diatur prompt (≤ 3 kalimat) dan tidyReply. */
export const ANTHROPIC_MAX_TOKENS = 16000;

export const ANTHROPIC_EFFORTS = ['low', 'medium', 'high'] as const;
export type AnthropicEffort = (typeof ANTHROPIC_EFFORTS)[number];

/**
 * Effort bawaan "low": panduan Anthropic untuk Sonnet 5.5 menyarankan low untuk chat, dan balasan harus
 * selesai dalam batas waktu Netlify Function (±10 detik). Bisa dinaikkan lewat env ANTHROPIC_EFFORT saat uji.
 */
export const ANTHROPIC_DEFAULT_EFFORT: AnthropicEffort = 'low';

export function resolveEffort(raw: string | undefined): AnthropicEffort {
  const value = (raw ?? '').trim().toLowerCase();
  return (ANTHROPIC_EFFORTS as readonly string[]).includes(value) ? (value as AnthropicEffort) : ANTHROPIC_DEFAULT_EFFORT;
}

/**
 * Parameter Messages API. Giliran "model" (Gari) dipetakan ke "assistant".
 * Tidak mengirim `temperature`: Claude Sonnet 5.5 menolak nilai sampling selain bawaan (400).
 */
export function buildAnthropicParams(
  prompt: Prompt,
  { model = ANTHROPIC_DEFAULT_MODEL, effort = ANTHROPIC_DEFAULT_EFFORT }: { model?: string; effort?: AnthropicEffort } = {},
): Anthropic.Beta.Messages.MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: ANTHROPIC_MAX_TOKENS,
    betas: [ANTHROPIC_FALLBACK_BETA],
    fallbacks: 'default',
    output_config: { effort },
    // Prompt sistem sama untuk semua siswa → di-cache agar lebih hemat.
    system: [{ type: 'text', text: prompt.system, cache_control: { type: 'ephemeral' } }],
    messages: prompt.turns.map((t) => ({ role: t.role === 'model' ? 'assistant' : 'user', content: t.text })),
  };
}

export type AnthropicReply = { ok: true; text: string } | { ok: false; kind: 'blocked' | 'empty' };

/**
 * Mengambil teks balasan (blok "text" saja; blok thinking/fallback diabaikan).
 * stop_reason "refusal" = model menolak (setelah fallback) → pesan ramah "blocked".
 * stop_reason "max_tokens" dengan teks → teks dipakai (dirapikan tidyReply); tanpa teks → "empty".
 */
export function readAnthropicReply(message: Pick<Anthropic.Beta.BetaMessage, 'content' | 'stop_reason'>): AnthropicReply {
  if (message.stop_reason === 'refusal') return { ok: false, kind: 'blocked' };
  const text = message.content
    .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();
  return text ? { ok: true, text } : { ok: false, kind: 'empty' };
}

export type AnthropicErrorKind =
  | 'invalid-key'
  | 'billing'
  | 'quota'
  | 'overloaded'
  | 'model-unavailable'
  | 'bad-request'
  | 'timeout'
  | 'unknown';

/** Mengelompokkan galat SDK memakai kelas galat bertipe (bukan mencocokkan teks pesan). */
export function classifyAnthropicError(err: unknown): AnthropicErrorKind {
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'timeout';
  if (err instanceof Anthropic.APIConnectionError) return 'unknown';
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return 'invalid-key';
  if (err instanceof Anthropic.PaymentRequiredError) return 'billing';
  if (err instanceof Anthropic.RateLimitError) return 'quota';
  if (err instanceof Anthropic.NotFoundError) return 'model-unavailable';
  if (err instanceof Anthropic.InternalServerError) return 'overloaded'; // 5xx, termasuk 529 overloaded
  if (err instanceof Anthropic.BadRequestError) return 'bad-request';
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'timeout';
  return 'unknown';
}

/** Pesan untuk siswa/guru (Bahasa Indonesia, ramah) beserta status HTTP yang dikirim ke aplikasi. */
export const ANTHROPIC_USER_ERRORS: Record<AnthropicErrorKind | 'blocked' | 'empty', { status: number; message: string }> = {
  'invalid-key': { status: 503, message: 'Gari AI belum terhubung: kunci API Anthropic tidak valid. Beri tahu pengelola aplikasi.' },
  billing: { status: 503, message: 'Kredit API Gari AI sedang habis. Beri tahu pengelola aplikasi, dan pakai petunjuk bertingkat dulu.' },
  quota: { status: 429, message: 'Gari AI sedang menerima terlalu banyak pertanyaan. Coba lagi sebentar lagi, atau pakai petunjuk bertingkat dulu.' },
  overloaded: { status: 503, message: 'Server AI sedang sibuk. Tunggu sebentar, lalu coba lagi.' },
  'model-unavailable': { status: 503, message: 'Model AI yang dipakai sedang tidak tersedia. Beri tahu pengelola aplikasi.' },
  'bad-request': { status: 502, message: 'Gari AI sedang tidak bisa dihubungi. Coba lagi nanti.' },
  unknown: { status: 502, message: 'Gari AI sedang tidak bisa dihubungi. Coba lagi nanti.' },
  blocked: { status: 422, message: 'Gari tidak bisa menanggapi pesan itu. Coba tanyakan hal lain tentang soal ini.' },
  empty: { status: 502, message: 'Gari AI tidak memberi jawaban. Coba kirim lagi.' },
  timeout: { status: 504, message: 'Gari AI terlalu lama menjawab. Coba lagi.' },
};
