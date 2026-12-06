import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { normalizeImage, MAX_UPLOAD_BYTES } from '../src/media/image.js';
import { appendGroupInput, mediaCategory, mediaId, mediaInput, galleryCategory, photoGroupInput } from '../src/media/media.input.js';

test('Fotogruppen verlangen 2 bis 100 eindeutige Bild-IDs und keine fremden Felder', () => {
  const ids = Array.from({ length: 101 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`);
  assert.deepEqual(photoGroupInput({ ids: ids.slice(0, 2) }), ids.slice(0, 2));
  assert.equal(photoGroupInput({ ids: ids.slice(0, 100) }).length, 100);
  for (const body of [
    {}, { ids: [] }, { ids: ids.slice(0, 1) }, { ids }, { ids: [ids[0], ids[0]] },
    { ids: [ids[0], 2] }, { ids: [ids[0], '../../x'] }, { ids: ids.slice(0, 2), category: 'TRAVEL' },
  ]) assert.throws(() => photoGroupInput(body));
});

test('Bilddaten verlangen Kategorie und begrenzte Sortierung, Bildtexte sind optional', () => {
  const input = { category: 'SAMMY', title: ' Sammy ', altText: ' Hund am See ', description: '', sortOrder: 0 };
  assert.equal(mediaInput(input).data.title, 'Sammy');
  assert.equal(mediaInput(input).data.description, null);
  for (const invalid of [
    { ...input, category: 'INVALID' }, { ...input, title: 'x'.repeat(201) },
    { ...input, title: null }, { ...input, altText: 1 }, { ...input, altText: 'x'.repeat(501) },
    { ...input, sortOrder: 0.5 }, { ...input, sortOrder: -1 }, { ...input, sortOrder: 1000001 },
    { ...input, status: 'PUBLISHED' },
  ]) assert.throws(() => mediaInput(invalid));
  assert.throws(() => mediaInput(input, true));
  assert.equal(mediaInput({ ...input, revision: 2 }, true).revision, 2);
  assert.throws(() => galleryCategory(['SAMMY']));
});

test('Medienvalidierung nennt Bild-IDs und alle gültigen Kategorien korrekt', () => {
  assert.throws(() => mediaId('ungültig'), { message: 'Ungültige Bild-ID.' });
  assert.throws(() => mediaCategory('INVALID'), { message: 'Kategorie muss DRAWING, SAMMY oder TRAVEL sein.' });
  assert.equal(mediaCategory('TRAVEL'), 'TRAVEL');
  assert.throws(() => galleryCategory('TRAVEL'), { message: 'Kategorie muss DRAWING oder SAMMY sein.' });
});

test('Alternativtexte werden aus optionalen Bildunterschriften übernommen, individuelle Texte bleiben erhalten', () => {
  const input = { category: 'TRAVEL', description: '', sortOrder: 0 };
  const empty = mediaInput(input).data;
  assert.equal(empty.title, '');
  assert.equal(empty.altText, '');
  assert.equal(mediaInput({ ...input, title: ' ', altText: ' ' }).data.altText, '');
  const caption = mediaInput({ ...input, title: ' Am See ', titleEn: ' At the lake ', altTextEn: '' }).data;
  assert.equal(caption.title, 'Am See');
  assert.equal(caption.altText, 'Am See');
  assert.equal(caption.titleEn, 'At the lake');
  assert.equal(caption.altTextEn, 'At the lake');
  assert.equal(mediaInput({ ...input, title: 'Sammy', altText: ' Hund am See ' }).data.altText, 'Hund am See');
  assert.equal(mediaInput({ ...input, titleEn: 'Sammy', altTextEn: ' Dog by the lake ' }).data.altTextEn, 'Dog by the lake');
  const updated = mediaInput({ ...input, title: '', altText: '', revision: 1 }, true);
  assert.equal(updated.data.altText, '');
  assert.equal(updated.data.titleEn, undefined);
  assert.equal(updated.data.altTextEn, undefined);
  for (const category of ['DRAWING', 'SAMMY']) {
    assert.equal(mediaInput({ ...input, category, title: '', altText: '' }).data.title, '');
  }
});

test('Nachträgliche Gruppenfotos verlangen mindestens eine eindeutige Bild-ID und eine aktuelle Revision', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(appendGroupInput({ ids: [id], revision: 0 }), { ids: [id], revision: 0 });
  for (const body of [
    { ids: [], revision: 0 }, { ids: [id] }, { ids: [id], revision: -1 }, { ids: [id], revision: '0' },
    { ids: [id, id], revision: 0 }, { ids: ['invalid'], revision: 0 }, { ids: [1], revision: 0 },
    { ids: [id], revision: 0, status: 'PUBLISHED' },
    { ids: Array.from({ length: 101 }, () => id), revision: 0 },
  ]) assert.throws(() => appendGroupInput(body));
});

test('Bilder werden orientiert, begrenzt und ohne EXIF neu kodiert', async () => {
  const source = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: 'green' } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const result = await normalizeImage(source);
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.width, 1280);
  assert.equal(metadata.height, 2560);
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.orientation, undefined);
  assert.equal(metadata.icc, undefined);
});

test('Echte PNG/JPEG/WebP sind erlaubt, SVG, GIF und defekte Dateien nicht', async () => {
  for (const format of ['png', 'jpeg', 'webp'] as const) {
    const source = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } }).toFormat(format).toBuffer();
    assert.equal((await sharp(await normalizeImage(source)).metadata()).format, 'webp');
  }
  for (const source of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'),
    Buffer.from('not an image'),
    Buffer.alloc(0),
    Buffer.alloc(MAX_UPLOAD_BYTES + 1),
    await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).gif().toBuffer(),
    await sharp({ create: { width: 6400, height: 6400, channels: 3, background: 'white' } }).png().toBuffer(),
  ]) await assert.rejects(normalizeImage(source));
});
