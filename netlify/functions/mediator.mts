/**
 * Netlify Function: Gari AI – Asisten Belajar Matematika → penyedia AI (server-side).
 *
 * PENYEDIA AI: env AI_PROVIDER =
 *   - "cloudflare" (bawaan bila kosong): Cloudflare Workers AI, env CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN,
 *     opsional CLOUDFLARE_MODEL (bawaan @cf/google/gemma-4-26b-a4b-it).
 *   - "gemini": env GEMINI_API_KEY (opsional GEMINI_MODEL, GEMINI_FALLBACK_MODEL).
 *     PERHATIAN: ketentuan Gemini API melarang pengguna < 18 tahun; jangan dipakai untuk siswa.
 *   - "anthropic": env ANTHROPIC_API_KEY (opsional ANTHROPIC_MODEL, ANTHROPIC_EFFORT).
 *   Nilai lain ditolak (gagal tertutup).
 *
 * Tanpa kode aktivasi: siswa memakai Gari AI langsung. Pengamanan yang tetap berlaku: token/kunci hanya di
 * server, CORS allowlist, POST saja, batas ukuran & validasi isi, batas laju per IP dan per instance,
 * batas waktu, tanpa percobaan ulang ke penyedia (kecuali model cadangan Gemini), log tanpa isi percakapan.
 */
import Anthropic from '@anthropic-ai/sdk';
import { LIMITS, buildPrompt, tidyReply, validateRequest, type Prompt } from '../../src/lib/ai/prompt';
import { PROVIDER_KEY_ENV, resolveProvider } from '../../src/lib/ai/provider';
import {
  ANTHROPIC_DEFAULT_MODEL,
  ANTHROPIC_USER_ERRORS,
  buildAnthropicParams,
  classifyAnthropicError,
  readAnthropicReply,
  resolveEffort,
  type AnthropicErrorKind,
} from '../../src/lib/ai/anthropic';
import {
  CLOUDFLARE_DEFAULT_MODEL,
  CLOUDFLARE_USER_ERRORS,
  buildCloudflareBody,
  classifyCloudflareError,
  cloudflareUrl,
  readCloudflareReply,
  type CloudflareErrorKind,
} from '../../src/lib/ai/cloudflare';
import {
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODEL,
  RETRY_WITH_FALLBACK,
  USER_ERRORS,
  buildGeminiBody,
  classifyGeminiError,
  geminiUrl,
  readGeminiReply,
  type GeminiErrorKind,
} from '../../src/lib/ai/gemini';

export const config = { path: '/api/mediator' };

const ALLOWED_ORIGINS = [
  /^https:\/\/([a-z0-9-]+--)?garisku\.netlify\.app$/,
  /^https:\/\/sitinurhasanah-byte\.github\.io$/,
  /^capacitor:\/\/localhost$/,
  /^https?:\/\/localhost(:(5173|4173|8888))?$/,
];

/** Batas total waktu agar tetap di bawah batas eksekusi Netlify Function (±10 detik). */
const DEADLINE_MS = 9000;

// Pembatas di memori per instance (upaya terbaik, bukan jaminan: hilang saat instance baru dibuat dan
// tidak dibagi antar-instance): 20 permintaan / 10 menit / IP, dan 300 permintaan / 10 menit per instance.
// Satu kelas di sekolah sering berbagi satu IP, jadi batas per IP tidak diperketat.
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 20;
const MAX_PER_INSTANCE = 300;
const hits = new Map<string, number[]>();
let instanceHits: number[] = [];

function rateLimited(ip: string): boolean {
  const now = Date.now();
  instanceHits = instanceHits.filter((t) => now - t < WINDOW_MS);
  if (instanceHits.length >= MAX_PER_INSTANCE) return true;
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  if (recent.length > MAX_PER_WINDOW) return true;
  instanceHits.push(now);
  return false;
}

function json(status: number, body: unknown, origin: string | null): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return new Response(JSON.stringify(body), { status, headers });
}

type CallResult = { ok: true; text: string } | { ok: false; kind: GeminiErrorKind | 'blocked' | 'empty' | 'timeout' };

async function callGemini(model: string, apiKey: string, body: unknown, timeoutMs: number): Promise<CallResult> {
  try {
    const res = await fetch(geminiUrl(model), {
      method: 'POST',
      // Kunci di header (bukan di URL) agar tidak tercatat di log alamat.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(timeoutMs, 1000)),
    });
    const data: unknown = await res.json().catch(() => ({}));
    if (!res.ok) {
      const kind = classifyGeminiError(res.status, data);
      const msg = (data as { error?: { message?: string } }).error?.message ?? '';
      console.error(`Gemini ${model} error`, res.status, kind, msg.slice(0, 200));
      return { ok: false, kind };
    }
    return readGeminiReply(data);
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    console.error(`Gemini ${model} failure`, timeout ? 'timeout' : err);
    return { ok: false, kind: timeout ? 'timeout' : 'unknown' };
  }
}

interface NetlifyContext {
  ip?: string;
}

export default async (req: Request, context: NetlifyContext): Promise<Response> => {
  const startedAt = Date.now();
  const origin = req.headers.get('origin');
  const allowed = origin !== null && ALLOWED_ORIGINS.some((re) => re.test(origin));
  const corsOrigin = allowed ? origin : null;

  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: allowed ? 204 : 403,
      headers: allowed
        ? {
            'Access-Control-Allow-Origin': origin!,
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '86400',
            Vary: 'Origin',
          }
        : {},
    });
  }
  if (!allowed) return json(403, { error: 'Asal permintaan tidak diizinkan.' }, null);
  if (req.method !== 'POST') return json(405, { error: 'Gunakan POST.' }, corsOrigin);

  const provider = resolveProvider(process.env.AI_PROVIDER);
  if (!provider) {
    console.error('AI_PROVIDER tidak dikenal; isi "cloudflare", "gemini", atau "anthropic".');
    return json(503, { error: 'Gari AI belum diaktifkan oleh pengelola aplikasi.' }, corsOrigin);
  }
  const apiKey = process.env[PROVIDER_KEY_ENV[provider]];
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!apiKey || (provider === 'cloudflare' && !accountId)) {
    console.error(`Gari AI: env untuk penyedia ${provider} belum lengkap.`);
    return json(503, { error: 'Gari AI belum diaktifkan oleh pengelola aplikasi.' }, corsOrigin);
  }

  if (rateLimited(context?.ip ?? 'unknown')) {
    return json(429, { error: 'Gari perlu istirahat sebentar. Coba lagi beberapa menit lagi.' }, corsOrigin);
  }

  const text = await req.text();
  if (text.length > LIMITS.body) return json(413, { error: 'Teks terlalu panjang.' }, corsOrigin);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json(400, { error: 'Permintaan tidak valid.' }, corsOrigin);
  }
  const parsed = validateRequest(raw);
  if (!parsed.ok) return json(400, { error: parsed.error }, corsOrigin);

  const prompt = buildPrompt(parsed.value);
  if (provider === 'cloudflare') return runCloudflare(prompt, accountId!, apiKey, startedAt, corsOrigin);
  return provider === 'anthropic'
    ? runAnthropic(prompt, apiKey, startedAt, corsOrigin)
    : runGemini(prompt, apiKey, startedAt, corsOrigin);
};

/**
 * Jalur Cloudflare Workers AI (bawaan). Satu panggilan, tanpa percobaan ulang (hemat kuota/Neuron).
 * Token di header Authorization (bukan URL). Log hanya jenis & status galat, bukan prompt atau token.
 */
async function runCloudflare(prompt: Prompt, accountId: string, apiToken: string, startedAt: number, corsOrigin: string | null): Promise<Response> {
  const model = process.env.CLOUDFLARE_MODEL || CLOUDFLARE_DEFAULT_MODEL;
  const remaining = DEADLINE_MS - (Date.now() - startedAt);
  let failure: CloudflareErrorKind | 'blocked' | 'empty' | 'timeout';
  try {
    const res = await fetch(cloudflareUrl(accountId, model), {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildCloudflareBody(prompt)),
      signal: AbortSignal.timeout(Math.max(remaining, 1000)),
    });
    const data: unknown = await res.json().catch(() => ({}));
    const success = (data as { success?: boolean }).success;
    if (!res.ok || success === false) {
      failure = classifyCloudflareError(res.ok ? 400 : res.status);
      console.error(`Cloudflare ${model} error`, res.status, failure);
    } else {
      const reply = readCloudflareReply(data);
      if (reply.ok) return json(200, { reply: tidyReply(reply.text), model }, corsOrigin);
      failure = reply.kind;
      console.error(`Cloudflare ${model} reply`, failure);
    }
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    failure = timeout ? 'timeout' : 'unknown';
    console.error(`Cloudflare ${model} failure`, failure);
  }
  const result = CLOUDFLARE_USER_ERRORS[failure];
  return json(result.status, { error: result.message }, corsOrigin);
}

/** Jalur Google Gemini (bawaan). Logika sama seperti sebelum dukungan Anthropic ditambahkan. */
async function runGemini(prompt: Prompt, apiKey: string, startedAt: number, corsOrigin: string | null): Promise<Response> {
  const primary = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const fallback = process.env.GEMINI_FALLBACK_MODEL ?? DEFAULT_FALLBACK_MODEL;
  const models = [primary, fallback].filter((m, i, all) => m && m !== 'none' && all.indexOf(m) === i);

  let last: CallResult = { ok: false, kind: 'unknown' };
  for (const model of models) {
    const remaining = () => DEADLINE_MS - (Date.now() - startedAt);
    if (remaining() < 1500) break;
    last = await callGemini(model, apiKey, buildGeminiBody(prompt), remaining());
    if (!last.ok && last.kind === 'thinking-unsupported' && remaining() >= 1500) {
      last = await callGemini(model, apiKey, buildGeminiBody(prompt, { thinking: false }), remaining());
    }
    if (last.ok) return json(200, { reply: tidyReply(last.text), model }, corsOrigin);
    if (!RETRY_WITH_FALLBACK.has(last.kind as GeminiErrorKind)) break;
  }
  const failure = USER_ERRORS[last.ok ? 'unknown' : last.kind];
  return json(failure.status, { error: failure.message }, corsOrigin);
}

/**
 * Jalur Anthropic (Claude), aktif hanya jika AI_PROVIDER=anthropic. Kunci dari env ANTHROPIC_API_KEY (server).
 * Tanpa percobaan ulang SDK (maxRetries 0) agar tetap di bawah batas waktu fungsi; penolakan ditangani
 * fallback sisi server Anthropic di dalam satu panggilan.
 */
async function runAnthropic(prompt: Prompt, apiKey: string, startedAt: number, corsOrigin: string | null): Promise<Response> {
  const model = process.env.ANTHROPIC_MODEL || ANTHROPIC_DEFAULT_MODEL;
  const effort = resolveEffort(process.env.ANTHROPIC_EFFORT);
  const remaining = DEADLINE_MS - (Date.now() - startedAt);
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: Math.max(remaining, 1000) });
  let failure: AnthropicErrorKind | 'blocked' | 'empty';
  try {
    const message = await client.beta.messages.create(buildAnthropicParams(prompt, { model, effort }));
    const reply = readAnthropicReply(message);
    if (reply.ok) return json(200, { reply: tidyReply(reply.text), model: message.model }, corsOrigin);
    failure = reply.kind;
    console.error(`Anthropic ${model} reply`, failure, message.stop_reason);
  } catch (err) {
    failure = classifyAnthropicError(err);
    // Hanya jenis & status galat yang dicatat, bukan isi pesan siswa.
    console.error(`Anthropic ${model} error`, failure, err instanceof Anthropic.APIError ? err.status : '');
  }
  const result = ANTHROPIC_USER_ERRORS[failure];
  return json(result.status, { error: result.message }, corsOrigin);
}
