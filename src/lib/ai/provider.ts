/**
 * Pemilihan penyedia AI untuk Gari AI.
 * Dibaca oleh Netlify Function dari environment variable AI_PROVIDER.
 * Modul ini tidak membaca atau menyimpan kunci API.
 */
export type AiProvider = 'cloudflare' | 'gemini' | 'anthropic';

/** Cloudflare menjadi penyedia utama secara bawaan. */
export const DEFAULT_PROVIDER: AiProvider = 'cloudflare';

/** Nama environment variable kunci API setiap penyedia. */
export const PROVIDER_KEY_ENV: Record<AiProvider, string> = {
  cloudflare: 'CLOUDFLARE_API_TOKEN',
  gemini: 'GEMINI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
};

/**
 * Nilai kosong → Cloudflare.
 * Nilai tidak dikenal → null agar kesalahan konfigurasi tidak diam-diam
 * mengalihkan permintaan ke penyedia lain.
 */
export function resolveProvider(raw: string | undefined): AiProvider | null {
  const value = (raw ?? '').trim().toLowerCase();

  if (!value) return DEFAULT_PROVIDER;

  if (
    value === 'cloudflare' ||
    value === 'gemini' ||
    value === 'anthropic'
  ) {
    return value;
  }

  return null;
}
