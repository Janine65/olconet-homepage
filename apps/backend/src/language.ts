import { BadRequestException } from '@nestjs/common';

export type Language = 'de' | 'en';

export function englishTranslationConfigured(): boolean {
  return !!process.env['DEEPL_API_KEY']?.trim();
}

export async function translateToEnglish(source: string, html = false): Promise<string> {
  const text = source.trim();
  if (!text) return '';
  const apiKey = process.env['DEEPL_API_KEY']?.trim();
  if (!apiKey) {
    throw new BadRequestException('Automatische Übersetzung ist nicht konfiguriert. Bitte DEEPL_API_KEY setzen.');
  }
  const endpoint = process.env['DEEPL_API_URL']?.trim() ||
    (apiKey.endsWith(':fx') ? 'https://api-free.deepl.com/v2/translate' : 'https://api.deepl.com/v2/translate');
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `DeepL-Auth-Key ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: [text],
      source_lang: 'DE',
      target_lang: 'EN-US',
      ...(html ? { tag_handling: 'html', ignore_tags: ['img'] } : {}),
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new BadRequestException(`Automatische Übersetzung fehlgeschlagen (${response.status}).${detail ? ` ${detail.slice(0, 300)}` : ''}`);
  }
  const result = await response.json() as { translations?: { text?: string }[] };
  const translatedText = result.translations?.[0]?.text?.trim();
  if (!translatedText) throw new BadRequestException('Der Übersetzungsdienst hat keinen englischen Text geliefert.');
  return translatedText;
}

export function language(value: unknown): Language {
  if (value === undefined || value === 'de') return 'de';
  if (value === 'en') return 'en';
  throw new BadRequestException('Sprache muss de oder en sein.');
}

export function translated(original: string, english: string, lang: Language) {
  return lang === 'en' && english.trim() ? english : original;
}

export function translatedMedia<T extends { title: string; titleEn: string; altText: string; altTextEn: string;
  description?: string | null; descriptionEn?: string }>(asset: T, lang: Language) {
  return { ...asset, title: translated(asset.title, asset.titleEn, lang), altText: translated(asset.altText, asset.altTextEn, lang),
    ...(asset.description !== undefined ? { description: translated(asset.description ?? '', asset.descriptionEn ?? '', lang) || null } : {}) };
}
