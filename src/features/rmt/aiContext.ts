import type { Item, Module, Step } from '../../lib/content/schema';
import { content, getFunction, getTool } from '../../lib/content/loader';
import { formatAnswer } from '../../lib/feedback/format';
import { assessConversation } from '../../lib/feedback/assessWork';
import { leaksAnswer, type AssessmentInfo, type MediatorMode, type MediatorRequest } from '../../lib/ai/prompt';

export function functionNames(ids: string[]): string[] {
  return ids.map((id) => {
    const fn = getFunction(id);
    return fn ? `${fn.id} ${fn.name}` : id;
  });
}

export function toolNames(module: Module): string[] {
  return module.rmt.tools.map((id) => getTool(id)?.name ?? id);
}

/** Konteks Gari AI untuk satu langkah soal. Kunci hanya disertakan pada mode evidence. */
export function stepContext(
  module: Module,
  item: Item,
  step: Step,
  mode: Extract<MediatorMode, 'hint' | 'evidence'>,
): Omit<MediatorRequest, 'studentText'> {
  const options = step.kind === 'choice' ? `\nPilihan: ${step.options.map((o, i) => `(${String.fromCharCode(65 + i)}) ${o}`).join('; ')}` : '';
  return {
    mode,
    topic: module.title,
    problem: `${item.context}\nDitanya: ${item.asked.join('; ')}\nLangkah ${step.stage} (${step.label}): ${step.prompt}${options}`,
    functions: functionNames(step.cognitiveFunctions.length ? step.cognitiveFunctions : module.rmt.functions),
    tools: toolNames(module),
    answer: mode === 'evidence' ? formatAnswer(step) : undefined,
  };
}

/** Konteks Gari AI untuk kartu materi (mode concept): isi kartu + jembatan bahasa sehari-hari modul. Tanpa kunci soal. */
export function cardContext(module: Module, index: number): Omit<MediatorRequest, 'studentText'> {
  const card = module.cards[index];
  return {
    mode: 'concept',
    topic: module.title,
    problem: `Kartu ${index + 1} dari ${module.cards.length}: ${card.title}\n${card.body}\nJembatan bahasa sehari-hari modul: ${module.rmt.bridge}`,
    functions: functionNames(module.rmt.functions),
    tools: toolNames(module),
  };
}

const optionsOf = (step: Step) =>
  step.kind === 'choice' ? ` Pilihan: ${step.options.map((o, i) => `(${String.fromCharCode(65 + i)}) ${o}`).join('; ')}` : '';

/**
 * Konteks Gari AI untuk contoh soal (mode example). Hanya contoh yang sedang dibuka, dan hanya langkah yang
 * SUDAH dibuka siswa yang disertai hasil + alasannya. Langkah berikutnya dikirim sebagai pertanyaan saja (tanpa hasil).
 */
export function exampleContext(module: Module, item: Item, steps: Step[], shown: number): Omit<MediatorRequest, 'studentText'> {
  const opened = steps.slice(0, shown);
  const next = steps[shown];
  const parts = [
    item.context,
    `Diketahui: ${item.given.join('; ')}`,
    `Ditanya: ${item.asked.join('; ')}`,
    `Langkah dibuka: ${opened.length} dari ${steps.length}.`,
    ...opened.map((s) => `Langkah ${s.stage} (${s.label}) SUDAH dibuka: ${s.prompt}${optionsOf(s)} → ${formatAnswer(s)}. Alasan: ${s.why}`),
    next
      ? `Langkah berikutnya BELUM dibuka (jangan sebut hasilnya): Langkah ${next.stage} (${next.label}): ${next.prompt}${optionsOf(next)}`
      : `Semua langkah sudah dibuka. Ringkasan: ${item.explanation}`,
  ];
  return {
    mode: 'example',
    topic: module.title,
    problem: parts.join('\n'),
    functions: functionNames(module.rmt.functions),
    tools: toolNames(module),
  };
}

/**
 * Hasil langkah contoh yang BELUM dibuka, untuk penyaring kebocoran di perangkat (tidak dikirim).
 * Hasil yang sudah tampil di konteks (mis. sama dengan langkah yang sudah dibuka) tidak dianggap rahasia.
 */
export function exampleSecrets(steps: Step[], shown: number, visibleText: string): string[] {
  return steps
    .slice(shown)
    .map((s) => (s.kind === 'choice' ? s.options[s.answer] : secretAnswerOf(s)))
    .filter((s): s is string => Boolean(s) && !leaksAnswer(visibleText, s));
}

/** Penilaian pekerjaan siswa di chat terhadap kunci langkah; hanya hasilnya yang dikirim ke Gari AI. */
export function assessForGari(item: Item, step: Step, current: string, earlier: string[]): AssessmentInfo {
  return assessConversation(step, current, earlier, content.misconceptions, `${item.context}\n${step.prompt}`);
}

/** Kunci langkah untuk penyaring kebocoran di perangkat (tidak dikirim). */
export function secretAnswerOf(step: Step): string | undefined {
  return step.kind === 'number' || step.kind === 'equation' ? step.answer : undefined;
}
