import { describe, expect, it } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { buildPrompt, SYSTEM_PROMPT, validateRequest, type MediatorRequest } from './prompt';
import {
  ANTHROPIC_DEFAULT_EFFORT,
  ANTHROPIC_DEFAULT_MODEL,
  ANTHROPIC_FALLBACK_BETA,
  ANTHROPIC_USER_ERRORS,
  buildAnthropicParams,
  classifyAnthropicError,
  readAnthropicReply,
  resolveEffort,
} from './anthropic';
import { DEFAULT_PROVIDER, PROVIDER_KEY_ENV, resolveProvider } from './provider';

function valid(raw: unknown): MediatorRequest {
  const r = validateRequest(raw);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

const base = { mode: 'hint', topic: 'Menghitung Gradien', problem: 'A(2, 3), B(4, 7). Berapa gradiennya?', functions: ['F19'], tools: ['Tabel'], studentText: 'Aku bingung' };
const withHistory = valid({
  ...base,
  history: [
    { role: 'student', text: 'apa itu gradien?' },
    { role: 'gari', text: 'Coba lihat tabelnya.' },
  ],
});

/** Galat persis seperti yang dibuat SDK dari respons HTTP. */
const apiError = (status: number) => Anthropic.APIError.generate(status, { type: 'error', error: { type: 'x', message: 'm' } }, 'm', new Headers());

describe('pemilihan penyedia AI (AI_PROVIDER)', () => {
  it('tidak diatur atau kosong → Cloudflare (bawaan)', () => {
    expect(DEFAULT_PROVIDER).toBe('cloudflare');
    expect(resolveProvider(undefined)).toBe('cloudflare');
    expect(resolveProvider('')).toBe('cloudflare');
    expect(resolveProvider('  ')).toBe('cloudflare');
  });

  it('menerima "cloudflare", "gemini", dan "anthropic" (tidak peka huruf besar/spasi)', () => {
    expect(resolveProvider('cloudflare')).toBe('cloudflare');
    expect(resolveProvider('gemini')).toBe('gemini');
    expect(resolveProvider(' Anthropic ')).toBe('anthropic');
  });

  it('nilai tidak dikenal ditolak (gagal tertutup), tidak diam-diam memakai penyedia lain', () => {
    expect(resolveProvider('openai')).toBeNull();
    expect(resolveProvider('claude')).toBeNull();
    expect(resolveProvider('workers-ai')).toBeNull();
  });

  it('setiap penyedia memakai env kuncinya sendiri', () => {
    expect(PROVIDER_KEY_ENV).toEqual({ cloudflare: 'CLOUDFLARE_API_TOKEN', gemini: 'GEMINI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' });
  });
});

describe('adaptor Anthropic: parameter permintaan', () => {
  const params = buildAnthropicParams(buildPrompt(withHistory));

  it('model Claude Sonnet 5.5, effort low, fallback sisi server', () => {
    expect(ANTHROPIC_DEFAULT_MODEL).toBe('claude-sonnet-5-5');
    expect(params.model).toBe('claude-sonnet-5-5');
    expect(params.output_config).toEqual({ effort: 'low' });
    expect(params.betas).toEqual([ANTHROPIC_FALLBACK_BETA]);
    expect(params.fallbacks).toBe('default');
    expect(params.max_tokens).toBeGreaterThanOrEqual(4096);
  });

  it('ID model terverifikasi: Claude Sonnet 5.5, bukan Claude Sonnet 5, tanpa akhiran tanggal', () => {
    expect(ANTHROPIC_DEFAULT_MODEL).not.toBe('claude-sonnet-5');
    expect(ANTHROPIC_DEFAULT_MODEL).toMatch(/^claude-sonnet-5-5$/);
    // ID ini juga ada di union tipe `Model` SDK (dicek saat lint): penugasan ke tipe sempit di bawah gagal jika salah ketik.
    const sdkModel: Extract<Anthropic.Model, 'claude-sonnet-5-5' | 'claude-sonnet-5'> = 'claude-sonnet-5-5';
    expect(sdkModel).toBe(ANTHROPIC_DEFAULT_MODEL);
  });

  it('prompt sistem cukup panjang untuk di-cache (minimum Sonnet 5.5: 512 token)', () => {
    // Perkiraan konservatif ±4 karakter per token; di bawah minimum, API memproses tanpa cache (tanpa galat).
    expect(SYSTEM_PROMPT.length / 4).toBeGreaterThan(512);
  });

  it('beta fallback memakai tanggal yang mendukung bentuk "default"', () => {
    expect(ANTHROPIC_FALLBACK_BETA).toBe('server-side-fallback-2026-07-01');
  });

  it('prompt pedagogis tidak berubah: prompt sistem yang sama persis (RMT + Cognitive Load), di-cache', () => {
    expect(params.system).toEqual([{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
  });

  it('giliran user/model dipetakan ke user/assistant dengan isi yang sama', () => {
    const prompt = buildPrompt(withHistory);
    expect(params.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(params.messages.map((m) => m.content)).toEqual(prompt.turns.map((t) => t.text));
  });

  it('tanpa temperature/top_p/top_k (ditolak Sonnet 5.5) dan tanpa kunci API', () => {
    expect(params).not.toHaveProperty('temperature');
    expect(params).not.toHaveProperty('top_p');
    expect(JSON.stringify(params)).not.toMatch(/api[_-]?key/i);
  });

  it('model dan effort bisa diganti; effort tidak sah kembali ke low', () => {
    expect(buildAnthropicParams(buildPrompt(withHistory), { model: 'claude-haiku-5-5', effort: 'medium' })).toMatchObject({ model: 'claude-haiku-5-5', output_config: { effort: 'medium' } });
    expect(resolveEffort('HIGH')).toBe('high');
    expect(resolveEffort('max')).toBe(ANTHROPIC_DEFAULT_EFFORT);
    expect(resolveEffort(undefined)).toBe('low');
  });
});

describe('adaptor Anthropic: membaca balasan', () => {
  type Msg = Parameters<typeof readAnthropicReply>[0];
  const msg = (content: unknown[], stop_reason: string | null = 'end_turn') => ({ content, stop_reason }) as unknown as Msg;

  it('respons normal: hanya blok text, blok thinking diabaikan', () => {
    const m = msg([{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'Coba lihat ' }, { type: 'text', text: 'tabelnya.' }]);
    expect(readAnthropicReply(m)).toEqual({ ok: true, text: 'Coba lihat tabelnya.' });
  });

  it('refusal → pesan ramah "blocked"', () => {
    expect(readAnthropicReply(msg([{ type: 'text', text: 'x' }], 'refusal'))).toEqual({ ok: false, kind: 'blocked' });
  });

  it('batas token: teks yang ada tetap dipakai; tanpa teks → "empty"', () => {
    expect(readAnthropicReply(msg([{ type: 'text', text: 'Langkah pertama' }], 'max_tokens'))).toEqual({ ok: true, text: 'Langkah pertama' });
    expect(readAnthropicReply(msg([{ type: 'thinking', thinking: '', signature: 's' }], 'max_tokens'))).toEqual({ ok: false, kind: 'empty' });
    expect(readAnthropicReply(msg([]))).toEqual({ ok: false, kind: 'empty' });
  });
});

describe('adaptor Anthropic: galat API dan timeout', () => {
  it('memakai kelas galat bertipe SDK', () => {
    expect(classifyAnthropicError(apiError(401))).toBe('invalid-key');
    expect(classifyAnthropicError(apiError(403))).toBe('invalid-key');
    expect(classifyAnthropicError(apiError(402))).toBe('billing');
    expect(classifyAnthropicError(apiError(429))).toBe('quota');
    expect(classifyAnthropicError(apiError(404))).toBe('model-unavailable');
    expect(classifyAnthropicError(apiError(529))).toBe('overloaded');
    expect(classifyAnthropicError(apiError(500))).toBe('overloaded');
    expect(classifyAnthropicError(apiError(400))).toBe('bad-request');
  });

  it('timeout dan putus koneksi', () => {
    expect(classifyAnthropicError(new Anthropic.APIConnectionTimeoutError())).toBe('timeout');
    expect(classifyAnthropicError(new Anthropic.APIConnectionError({ message: 'offline' }))).toBe('unknown');
    expect(classifyAnthropicError(new Error('lain'))).toBe('unknown');
  });

  it('setiap jenis galat punya pesan Bahasa Indonesia dan status HTTP', () => {
    for (const kind of ['invalid-key', 'billing', 'quota', 'overloaded', 'model-unavailable', 'bad-request', 'unknown', 'blocked', 'empty', 'timeout'] as const) {
      expect(ANTHROPIC_USER_ERRORS[kind].message.length).toBeGreaterThan(10);
      expect(ANTHROPIC_USER_ERRORS[kind].status).toBeGreaterThanOrEqual(400);
    }
    expect(ANTHROPIC_USER_ERRORS.timeout.status).toBe(504);
    expect(ANTHROPIC_USER_ERRORS.blocked.status).toBe(422);
  });
});
