/**
 * Adaptor Cloudflare Workers AI (REST /ai/run). Murni: tanpa fetch, tanpa token API.
 * HANYA dipakai Netlify Function (server); token dibaca di netlify/functions/mediator.mts.
 * Prompt pedagogis (RMT, Cognitive Load) tetap dari ./prompt.ts tanpa perubahan.
 * Rujukan: https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/ (diperiksa 02-12-2026).
 */
import type { Prompt } from './prompt';

/** Gemma 4 26B A4B (Google) di Workers AI. Bisa diganti lewat env CLOUDFLARE_MODEL. */
export const CLOUDFLARE_DEFAULT_MODEL = '@cf/google/gemma-4-26b-a4b-it';

/** ID model berbentuk "@cf/<vendor>/<nama>"; dicek agar env yang salah tidak menyusun URL aneh. */
const MODEL_ID = /^@cf\/[a-z0-9-]+\/[a-z0-9.\-_]+$/i;

export function cloudflareUrl(accountId: string, model: string = CLOUDFLARE_DEFAULT_MODEL): string {
  if (!MODEL_ID.test(model)) throw new Error('ID model Cloudflare tidak sah.');
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`;
}

export interface CloudflareBody {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  max_completion_tokens: number;
  temperature: number;
  chat_template_kwargs: { enable_thinking: boolean };
}

/**
 * Pesan: system (prompt pedagogis) → giliran siswa/Gari berurutan (model → assistant).
 * Reasoning Gemma 4 aktif secara bawaan; dimatikan (setara thinkingLevel MINIMAL pada Gemini) agar
 * balasan selesai dalam batas waktu Netlify Function (±10 detik). Suhu & panjang keluaran = jalur Gemini.
 */
export function buildCloudflareBody(prompt: Prompt): CloudflareBody {
  return {
    messages: [
      { role: 'system', content: prompt.system },
      ...prompt.turns.map((t) => ({ role: t.role === 'model' ? ('assistant' as const) : ('user' as const), content: t.text })),
    ],
    max_completion_tokens: 512,
    temperature: 0.4,
    chat_template_kwargs: { enable_thinking: false },
  };
}

export type CloudflareReply = { ok: true; text: string } | { ok: false; kind: 'blocked' | 'empty' };

interface CloudflareEnvelope {
  result?: {
    /** Format model baru (gaya OpenAI), dipakai Gemma 4. */
    choices?: Array<{ finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }>;
    /** Format model lama Workers AI (mis. Llama 3.1), jika CLOUDFLARE_MODEL diganti. */
    response?: string;
  };
}

/** Mengambil teks dari amplop REST {result, success, errors}; membedakan diblokir vs kosong. */
export function readCloudflareReply(data: unknown): CloudflareReply {
  const result = ((data ?? {}) as CloudflareEnvelope).result ?? {};
  const choice = result.choices?.[0];
  const text = (typeof choice?.message?.content === 'string' ? choice.message.content : result.response ?? '').trim();
  if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) return { ok: false, kind: 'blocked' };
  return text ? { ok: true, text } : { ok: false, kind: 'empty' };
}

export type CloudflareErrorKind = 'invalid-key' | 'quota' | 'overloaded' | 'model-unavailable' | 'bad-request' | 'unknown';

/** Mengelompokkan galat HTTP Cloudflare (amplop galat v4: errors[{code, message}]). */
export function classifyCloudflareError(status: number): CloudflareErrorKind {
  if (status === 401 || status === 403) return 'invalid-key';
  if (status === 429) return 'quota';
  if (status === 404) return 'model-unavailable';
  if (status >= 500) return 'overloaded';
  if (status === 400 || status === 413 || status === 422) return 'bad-request';
  return 'unknown';
}

/** Pesan untuk siswa/guru (Bahasa Indonesia, ramah) beserta status HTTP yang dikirim ke aplikasi. */
export const CLOUDFLARE_USER_ERRORS: Record<CloudflareErrorKind | 'blocked' | 'empty' | 'timeout', { status: number; message: string }> = {
  'invalid-key': { status: 503, message: 'Gari AI belum terhubung. Beri tahu pengelola aplikasi, dan pakai petunjuk bertingkat dulu.' },
  quota: { status: 429, message: 'Gari AI sedang menerima terlalu banyak pertanyaan. Coba lagi sebentar lagi, atau pakai petunjuk bertingkat dulu.' },
  overloaded: { status: 503, message: 'Server AI sedang sibuk. Tunggu sebentar, lalu coba lagi.' },
  'model-unavailable': { status: 503, message: 'Model AI yang dipakai sedang tidak tersedia. Beri tahu pengelola aplikasi.' },
  'bad-request': { status: 502, message: 'Gari AI sedang tidak bisa dihubungi. Coba lagi nanti.' },
  unknown: { status: 502, message: 'Gari AI sedang tidak bisa dihubungi. Coba lagi nanti.' },
  blocked: { status: 422, message: 'Gari tidak bisa menanggapi pesan itu. Coba tanyakan hal lain tentang soal ini.' },
  empty: { status: 502, message: 'Gari AI tidak memberi jawaban. Coba kirim lagi.' },
  timeout: { status: 504, message: 'Gari AI terlalu lama menjawab. Coba lagi.' },
};
