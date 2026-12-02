import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPrompt, SYSTEM_PROMPT, validateRequest, type MediatorRequest } from './prompt';
import {
  CLOUDFLARE_DEFAULT_MODEL,
  CLOUDFLARE_USER_ERRORS,
  buildCloudflareBody,
  classifyCloudflareError,
  cloudflareUrl,
  readCloudflareReply,
} from './cloudflare';
import { askMediator } from './mediator';
import { migrateSettings } from '../../store/useSettingsStore';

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

describe('adaptor Cloudflare: alamat & isi permintaan', () => {
  it('endpoint REST /ai/run dengan model Gemma 4 bawaan', () => {
    expect(CLOUDFLARE_DEFAULT_MODEL).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(cloudflareUrl('abc123')).toBe('https://api.cloudflare.com/client/v4/accounts/abc123/ai/run/@cf/google/gemma-4-26b-a4b-it');
  });

  it('ID akun di-encode; ID model yang tidak sah ditolak', () => {
    expect(cloudflareUrl('a/b')).toContain('/accounts/a%2Fb/ai/run/');
    expect(() => cloudflareUrl('abc', '../../x')).toThrow();
  });

  it('pesan: system (prompt pedagogis yang sama persis) → user/assistant berurutan', () => {
    const prompt = buildPrompt(withHistory);
    const body = buildCloudflareBody(prompt);
    expect(body.messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
    expect(body.messages.slice(1).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(body.messages.slice(1).map((m) => m.content)).toEqual(prompt.turns.map((t) => t.text));
  });

  it('reasoning dimatikan, panjang & suhu sama dengan jalur Gemini, tanpa token di body', () => {
    const body = buildCloudflareBody(buildPrompt(withHistory));
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body.max_completion_tokens).toBe(512);
    expect(body.temperature).toBe(0.4);
    expect(Object.keys(body).sort()).toEqual(['chat_template_kwargs', 'max_completion_tokens', 'messages', 'temperature']);
    expect(JSON.stringify(body)).not.toMatch(/bearer|authorization|api_token/i);
  });
});

describe('adaptor Cloudflare: membaca balasan', () => {
  const choices = (content: string | null, finish_reason = 'stop') => ({ success: true, errors: [], result: { choices: [{ index: 0, finish_reason, message: { role: 'assistant', content, refusal: null } }] } });

  it('format Gemma 4: result.choices[0].message.content', () => {
    expect(readCloudflareReply(choices('  Coba lihat tabelnya. '))).toEqual({ ok: true, text: 'Coba lihat tabelnya.' });
  });

  it('format model lama: result.response', () => {
    expect(readCloudflareReply({ success: true, result: { response: 'Halo' } })).toEqual({ ok: true, text: 'Halo' });
  });

  it('kosong / null / batas token tanpa teks → "empty"', () => {
    expect(readCloudflareReply(choices(null, 'length'))).toEqual({ ok: false, kind: 'empty' });
    expect(readCloudflareReply(choices('   '))).toEqual({ ok: false, kind: 'empty' });
    expect(readCloudflareReply({})).toEqual({ ok: false, kind: 'empty' });
    expect(readCloudflareReply(null)).toEqual({ ok: false, kind: 'empty' });
  });

  it('content_filter → "blocked"', () => {
    expect(readCloudflareReply(choices('x', 'content_filter'))).toEqual({ ok: false, kind: 'blocked' });
  });
});

describe('adaptor Cloudflare: galat', () => {
  it('status HTTP → jenis galat', () => {
    expect(classifyCloudflareError(401)).toBe('invalid-key');
    expect(classifyCloudflareError(403)).toBe('invalid-key');
    expect(classifyCloudflareError(429)).toBe('quota');
    expect(classifyCloudflareError(404)).toBe('model-unavailable');
    expect(classifyCloudflareError(500)).toBe('overloaded');
    expect(classifyCloudflareError(400)).toBe('bad-request');
    expect(classifyCloudflareError(418)).toBe('unknown');
  });

  it('setiap jenis galat punya pesan Bahasa Indonesia tanpa menyebut token', () => {
    for (const v of Object.values(CLOUDFLARE_USER_ERRORS)) {
      expect(v.status).toBeGreaterThanOrEqual(400);
      expect(v.message).not.toMatch(/token|cloudflare/i);
    }
    expect(CLOUDFLARE_USER_ERRORS.timeout.status).toBe(504);
  });
});

describe('frontend tanpa kode aktivasi', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('askMediator tidak mengirim X-Gari-Test-Token dan menerima format { reply, model }', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ reply: 'Coba hitung selisih y dulu.', model: CLOUDFLARE_DEFAULT_MODEL }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('window', { location: { hostname: 'garisku.netlify.app', port: '', protocol: 'https:' } });

    const result = await askMediator(withHistory, '2');
    expect(result).toEqual({ ok: true, reply: 'Coba hitung selisih y dulu.' });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/mediator');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    const sent = JSON.parse(String(init.body)) as MediatorRequest;
    expect(sent.history).toEqual(withHistory.history);
    expect(String(init.body)).not.toContain('"2"'); // kunci jawaban tidak dikirim
  });

  it('pengaturan lama: kode uji dihapus dari perangkat dan Gari AI ditampilkan', () => {
    expect(migrateSettings({ fontScale: 'large', theme: 'dark', aiEnabled: false, aiTestToken: 'rahasia' }, 0)).toEqual({ fontScale: 'large', theme: 'dark', aiEnabled: true });
    expect(migrateSettings({ aiEnabled: false }, 1)).toEqual({ aiEnabled: false });
  });
});
