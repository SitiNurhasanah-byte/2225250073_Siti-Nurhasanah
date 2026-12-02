import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export type FontScale = 'normal' | 'large';
export type Theme = 'system' | 'light' | 'dark';

interface SettingsState {
  fontScale: FontScale;
  theme: Theme;
  /**
   * Gari AI aktif secara bawaan, tanpa kode aktivasi. Ini hanya preferensi tampilan:
   * siswa/guru bisa menyembunyikannya (CLAUDE.md aturan 8: Gari AI opsional dan bisa dimatikan).
   */
  aiEnabled: boolean;
  setAiEnabled: (v: boolean) => void;
  setFontScale: (v: FontScale) => void;
  setTheme: (v: Theme) => void;
}

/**
 * Versi 0 menyimpan aiEnabled (bawaan nonaktif) dan aiTestToken (kode uji). Versi 1: kode uji dihapus
 * dari perangkat dan Gari AI diaktifkan, karena nilai nonaktif lama berasal dari mode uji, bukan pilihan siswa.
 */
export function migrateSettings(persisted: unknown, version: number): unknown {
  if (version >= 1 || typeof persisted !== 'object' || persisted === null) return persisted;
  const { aiTestToken: _removed, ...rest } = persisted as Record<string, unknown>;
  void _removed;
  return { ...rest, aiEnabled: true };
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      fontScale: 'normal',
      theme: 'system',
      aiEnabled: true,
      setAiEnabled: (aiEnabled) => set({ aiEnabled }),
      setFontScale: (fontScale) => set({ fontScale }),
      setTheme: (theme) => set({ theme }),
    }),
    {
      name: 'garisku-settings',
      version: 1,
      migrate: (persisted, version) => migrateSettings(persisted, version) as SettingsState,
      storage: createJSONStorage(() => localStorage),
    },
  ),
);
