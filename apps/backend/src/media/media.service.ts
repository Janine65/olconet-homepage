import { BadRequestException, ConflictException, HttpException, Inject, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import type {} from 'multer';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { PrismaService } from '../prisma.service.js';
import { appendGroupInput, galleryCategory, mediaCategory, mediaInput, photoGroupInput } from './media.input.js';
import { Prisma } from '../generated/prisma/client.js';
import { lockMedia } from './media.lock.js';
import { normalizeImage } from './image.js';
import { mediaOrderBy, moveInput, orderToken } from './media.order.js';
import { Language, englishTranslationConfigured, translated, translatedMedia, translateToEnglish } from '../language.js';

const gallerySelect = {
  id: true, title: true, altText: true, description: true, category: true, sortOrder: true,
  status: true, revision: true, publishedAt: true,
  titleEn: true, altTextEn: true, descriptionEn: true,
  children: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true } },
} satisfies Prisma.MediaAssetSelect;

const publishedReportImage = {
  report: { status: 'PUBLISHED' },
  page: { status: 'PUBLISHED' },
} satisfies Prisma.ReportImageWhereInput;

@Injectable()
export class MediaService implements OnModuleInit {
  private readonly logger = new Logger(MediaService.name);
  readonly directory = resolve(process.env['UPLOAD_DIR'] || 'uploads');
  private processing = 0;

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private async fillEnglishData(data: Record<string, unknown>) {
    if (!englishTranslationConfigured()) return data;
    if (!data['titleEn'] && typeof data['title'] === 'string' && data['title'].trim()) {
      data['titleEn'] = await translateToEnglish(data['title']);
    }
    if (!data['altTextEn']) {
      if (typeof data['altText'] === 'string' && data['altText'].trim() &&
        data['altText'] === data['title']) {
        data['altTextEn'] = String(data['titleEn'] ?? '');
      } else if (typeof data['altText'] === 'string' && data['altText'].trim()) {
        data['altTextEn'] = await translateToEnglish(data['altText']);
      }
    }
    if (!data['descriptionEn'] && typeof data['description'] === 'string' && data['description'].trim()) {
      data['descriptionEn'] = await translateToEnglish(data['description']);
    }
    if (typeof data['titleEn'] === 'string' && data['titleEn'].length > 200) throw new BadRequestException('Die englische Bildunterschrift darf maximal 200 Zeichen lang sein.');
    if (typeof data['altTextEn'] === 'string' && data['altTextEn'].length > 500) throw new BadRequestException('Der englische Alternativtext darf maximal 500 Zeichen lang sein.');
    if (typeof data['descriptionEn'] === 'string' && data['descriptionEn'].length > 2000) throw new BadRequestException('Die englische Bildbeschreibung darf maximal 2000 Zeichen lang sein.');
    return data;
  }

  async onModuleInit() { await mkdir(this.directory, { recursive: true, mode: 0o700 }); }

  private path(key: string) {
    if (!/^[a-f0-9-]{36}(?:-(?:640|1280))?\.webp$/.test(key)) throw new Error('Ungültiger gespeicherter Bildschlüssel.');
    return resolve(this.directory, key);
  }

  private async imageVariant(storageKey: string, width: 640 | 1280) {
    const variantKey = storageKey.replace(/\.webp$/, `-${width}.webp`);
    try { return await readFile(this.path(variantKey)); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const image = await sharp(await readFile(this.path(storageKey)))
      .resize({ width }).webp({ quality: 82 }).toBuffer();
    try { await writeFile(this.path(variantKey), image, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    return readFile(this.path(variantKey));
  }

  async list(page: number, category?: unknown, publicOnly = false, lang: Language = 'de') {
    const where = {
      parentId: null,
      ...(category === undefined ? (publicOnly ? { category: { in: ['DRAWING', 'SAMMY'] as ('DRAWING' | 'SAMMY')[] } } : {}) :
        { category: publicOnly ? galleryCategory(category) : mediaCategory(category) }),
      ...(publicOnly ? { status: 'PUBLISHED' as const } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.mediaAsset.findMany({
        where, orderBy: [...mediaOrderBy], skip: (page - 1) * 20, take: 20,
        select: gallerySelect,
      }),
      this.prisma.mediaAsset.count({ where }),
    ]);
    return { items: publicOnly ? items.map(asset => translatedMedia(asset, lang)) : items, total, page, pageSize: 20 };
  }

  async latestPublicPhoto(categoryInput: unknown, lang: Language) {
    const category = mediaCategory(categoryInput);
    const asset = await this.prisma.mediaAsset.findFirst({
      where: category === 'TRAVEL'
        ? { category, reports: { some: publishedReportImage } }
        : { category, status: 'PUBLISHED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true, altText: true, altTextEn: true,
        reports: {
          where: publishedReportImage, orderBy: { reportId: 'asc' }, take: 1,
          select: { report: { select: { slug: true } } },
        },
      },
    });
    if (!asset) return null;
    const id = encodeURIComponent(asset.id);
    const altText = translated(asset.altText, asset.altTextEn, lang);
    if (category !== 'TRAVEL') return { altText, url: `/api/public/media/${id}/image` };
    const report = asset.reports[0]?.report;
    if (!report) throw new NotFoundException('Das Bild ist in diesem Bericht nicht verfügbar.');
    return { altText, url: `/api/public/reports/${encodeURIComponent(report.slug)}/images/${id}` };
  }

  async order(categoryInput: unknown, page: number) {
    const category = galleryCategory(categoryInput);
    return this.prisma.$transaction(async db => {
      const ordered = await db.mediaAsset.findMany({
        where: { category, parentId: null }, orderBy: [...mediaOrderBy], select: { id: true, revision: true },
      });
      const ids = ordered.slice((page - 1) * 20, page * 20).map(item => item.id);
      const assets = await db.mediaAsset.findMany({
        where: { id: { in: ids } }, select: { id: true, title: true, altText: true, status: true, _count: { select: { children: true } } },
      });
      const byId = new Map(assets.map(asset => [asset.id, asset]));
      return { items: ids.map((id, index) => ({ ...byId.get(id)!, position: (page - 1) * 20 + index + 1 })),
        total: ordered.length, page, pageSize: 20, category, token: orderToken(ordered) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async get(id: string) {
    const asset = await this.prisma.mediaAsset.findFirst({
      where: { id, parentId: null },
      select: gallerySelect,
    });
    if (!asset) throw new NotFoundException('Das Bild wurde nicht gefunden.');
    return asset;
  }

  async move(body: unknown) {
    const input = moveInput(body);
    try {
      return await this.prisma.$transaction(async db => {
        const ordered = await db.mediaAsset.findMany({
          where: { category: input.category, parentId: null }, orderBy: [...mediaOrderBy],
          select: { id: true, revision: true, sortOrder: true },
        });
        if (orderToken(ordered) !== input.token) {
          throw new ConflictException('Die Kategorie wurde zwischenzeitlich geändert. Bitte die Reihenfolge neu laden.');
        }
        const index = ordered.findIndex(item => item.id === input.assetId);
        if (index < 0) throw new NotFoundException('Das Bild ist nicht in dieser Kategorie.');
        if (input.position > ordered.length) throw new BadRequestException('Die Zielposition liegt ausserhalb der Kategorie.');
        if (ordered.length > 1000001) throw new BadRequestException('Die Kategorie ist für die automatische Sortierung zu gross.');
        if (index !== input.position - 1) {
          await lockMedia(db, this.prisma.databaseSchema, ordered.map(item => item.id));
          const [asset] = ordered.splice(index, 1);
          ordered.splice(input.position - 1, 0, asset!);
          await this.saveRanks(db, ordered.map((item, position) => ({ ...item, position })));
        }
        return { saved: true, position: input.position };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) { this.transactionError(error); }
  }

  private async saveRanks(db: Prisma.TransactionClient, items: { id: string; sortOrder: number; position: number }[]) {
    const changed = items.filter(item => item.sortOrder !== item.position);
    // Updating revisions prevents older metadata forms from undoing a new order.
    for (let offset = 0; offset < changed.length; offset += 500) {
      const rows = changed.slice(offset, offset + 500);
      await db.$executeRaw(Prisma.sql`UPDATE ${Prisma.raw(`"${this.prisma.databaseSchema.replace(/"/g, '""')}"."MediaAsset"`)} AS asset
        SET "sortOrder" = ranks.position, "revision" = asset."revision" + 1, "updatedAt" = CURRENT_TIMESTAMP
        FROM (VALUES ${Prisma.join(rows.map(item => Prisma.sql`(${item.id}::uuid, ${item.position}::integer)`))})
          AS ranks(id, position) WHERE asset."id" = ranks.id`);
    }
  }

  private async prependPublished(db: Prisma.TransactionClient, id: string, category: 'DRAWING' | 'SAMMY') {
    const ordered = await db.mediaAsset.findMany({
      where: { category, parentId: null, status: 'PUBLISHED', id: { not: id } },
      orderBy: [...mediaOrderBy], select: { id: true, sortOrder: true },
    });
    if (ordered.length > 1000000) throw new BadRequestException('Die Kategorie ist für die automatische Sortierung zu gross.');
    await lockMedia(db, this.prisma.databaseSchema, [id, ...ordered.map(item => item.id)]);
    await this.saveRanks(db, ordered.map((item, index) => ({ ...item, position: index + 1 })));
  }

  private transactionError(error: unknown): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      const adapter = error.meta?.['driverAdapterError'];
      const cause = adapter && typeof adapter === 'object' && 'cause' in adapter ? adapter.cause : undefined;
      const code = cause && typeof cause === 'object' && 'originalCode' in cause ? cause.originalCode : error.meta?.['code'];
      if (error.code === 'P2034' || (error.code === 'P2010' && ['40001', '40P01'].includes(String(code)))) {
        throw new ConflictException('Die Galerie wurde gleichzeitig geändert. Bitte neu laden und erneut versuchen.');
      }
    }
    throw error;
  }

  async group(body: unknown) {
    const ids = photoGroupInput(body);
    const id = ids[0]!;
    try {
      return await this.prisma.$transaction(async db => {
        await lockMedia(db, this.prisma.databaseSchema, ids);
        const assets = await db.mediaAsset.findMany({
          where: { id: { in: ids } }, include: { children: { select: { id: true } }, _count: { select: { reports: true } } },
        });
        const first = assets.find(asset => asset.id === id);
        if (!first || assets.length !== ids.length) throw new NotFoundException('Ein Bild der Fotogruppe wurde nicht gefunden.');
        // A lost response can safely be retried without creating another group.
        if (first.parentId === null && first.children.length === ids.length - 1 &&
          ids.slice(1).every(childId => first.children.some(child => child.id === childId))) return { id };
        if (assets.some(asset => asset.parentId !== null || asset.children.length || asset.status !== 'DRAFT' ||
          asset.revision !== 0 || asset._count.reports || asset.category === 'TRAVEL' ||
          asset.category !== first.category || asset.title !== first.title || asset.altText !== first.altText ||
          asset.titleEn !== first.titleEn || asset.altTextEn !== first.altTextEn || asset.descriptionEn !== first.descriptionEn)) {
          throw new ConflictException('Nur unveränderte Entwürfe derselben Galerie mit gemeinsamem Titel und Alternativtext können gruppiert werden.');
        }
        for (const [position, childId] of ids.slice(1).entries()) {
          await db.mediaAsset.update({ where: { id: childId }, data: { parentId: id, sortOrder: position, revision: { increment: 1 } } });
        }
        await db.mediaAsset.update({ where: { id }, data: { revision: { increment: 1 } } });
        return { id };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) { this.transactionError(error); }
  }

  async appendPhotos(id: string, body: unknown) {
    const { ids, revision } = appendGroupInput(body);
    if (ids.includes(id)) throw new BadRequestException('Das erste Foto der Gruppe darf nicht erneut hinzugefügt werden.');
    try {
      return await this.prisma.$transaction(async db => {
        await lockMedia(db, this.prisma.databaseSchema, [id, ...ids]);
        const group = await db.mediaAsset.findUnique({ where: { id },
          include: { children: { select: { id: true, sortOrder: true } } } });
        if (!group) throw new NotFoundException('Die Fotogruppe wurde nicht gefunden.');
        if (group.parentId || group.category === 'TRAVEL' || !group.children.length) {
          throw new BadRequestException('Fotos können nur bestehenden Fotogruppen von Sammy oder Meine Kreationen hinzugefügt werden.');
        }
        if (ids.every(photoId => group.children.some(child => child.id === photoId))) return { id };
        if (group.revision !== revision) throw new ConflictException('Die Fotogruppe wurde inzwischen geändert. Bitte die gespeicherte Fotogruppe neu laden und erneut versuchen.');
        if (group.children.length + 1 + ids.length > 100) throw new BadRequestException('Eine Fotogruppe darf insgesamt maximal 100 Fotos enthalten.');
        const photos = await db.mediaAsset.findMany({ where: { id: { in: ids } },
          include: { _count: { select: { children: true, reports: true } } } });
        if (photos.length !== ids.length) throw new NotFoundException('Ein hinzuzufügendes Foto wurde nicht gefunden.');
        if (photos.some(photo => photo.parentId || photo._count.children || photo._count.reports ||
          photo.status !== 'DRAFT' || photo.revision !== 0 || photo.category !== group.category)) {
          throw new ConflictException('Nur unveränderte, unzugeordnete Foto-Entwürfe derselben Kategorie können hinzugefügt werden.');
        }
        const nextOrder = Math.max(...group.children.map(child => child.sortOrder)) + 1;
        for (const [position, photoId] of ids.entries()) {
          await db.mediaAsset.update({ where: { id: photoId }, data: {
            parentId: id, sortOrder: nextOrder + position, revision: { increment: 1 },
            title: group.title, altText: group.altText, description: group.description,
            titleEn: group.titleEn, altTextEn: group.altTextEn, descriptionEn: group.descriptionEn,
            category: group.category, status: group.status, publishedAt: group.publishedAt,
          } });
        }
        await db.mediaAsset.update({ where: { id }, data: { revision: { increment: 1 } } });
        return { id };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) { this.transactionError(error); }
  }

  async upload(file: Express.Multer.File | undefined, body: unknown) {
    const input = mediaInput(body);
    input.data = await this.fillEnglishData(input.data) as typeof input.data;
    if (!file) throw new BadRequestException('Bitte genau eine Bilddatei hochladen.');
    const uploadFingerprint = createHash('sha256').update(file.buffer).update(JSON.stringify(input.data)).digest('hex');
    const existingUpload = async () => {
      if (!input.uploadKey) return null;
      const existing = await this.prisma.mediaAsset.findUnique({ where: { uploadKey: input.uploadKey } });
      if (!existing) return null;
      if (existing.uploadFingerprint !== uploadFingerprint) throw new ConflictException('Dieser Upload-Schlüssel wurde bereits für andere Bilddaten verwendet.');
      return { id: existing.id };
    };
    const existing = await existingUpload();
    if (existing) return existing;
    if (this.processing >= 2) throw new HttpException('Bildverarbeitung ausgelastet. Bitte erneut versuchen.', 429);
    this.processing++;
    try {
      const image = await normalizeImage(file.buffer);
      const storageKey = `${randomUUID()}.webp`;
      await writeFile(this.path(storageKey), image, { flag: 'wx', mode: 0o600 });
      try {
        return await this.prisma.mediaAsset.create({
          data: { ...input.data, uploadKey: input.uploadKey, uploadFingerprint, storageKey, originalName: file.originalname.slice(0, 255), mimeType: 'image/webp', byteSize: image.length },
          select: { id: true },
        });
      } catch (error) {
        try { await unlink(this.path(storageKey)); }
        catch (cleanupError) { this.logger.error('Verwaistes Upload konnte nicht entfernt werden.', cleanupError); }
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          const repeated = await existingUpload();
          if (repeated) return repeated;
        }
        throw error;
      }
    } finally { this.processing--; }
  }

  async save(id: string, body: unknown) {
    const input = mediaInput(body, true);
    const data = await this.fillEnglishData(input.data) as typeof input.data;
    const { revision } = input;
    return this.prisma.$transaction(async db => {
      await lockMedia(db, this.prisma.databaseSchema, [id]);
      const current = await db.mediaAsset.findUnique({ where: { id }, include: { _count: { select: { reports: true, children: true } } } });
      if (!current) throw new NotFoundException('Das Bild wurde nicht gefunden.');
      if (current.parentId) throw new ConflictException('Dieses Bild bitte über seine Fotogruppe bearbeiten.');
      if (current.revision !== revision) throw new ConflictException('Das Bild wurde zwischenzeitlich geändert. Bitte neu laden.');
      if (current._count.children && data.category === 'TRAVEL') throw new BadRequestException('Fotogruppen sind nur bei Sammy und Meine Kreationen erlaubt.');
      if (current.category !== data.category && (current._count.reports || (current.status === 'PUBLISHED' && data.category === 'TRAVEL'))) {
        throw new ConflictException('Vor dem Kategorie-Wechsel Berichtszuordnungen entfernen und Veröffentlichung zurücknehmen.');
      }
      const prepend = current.category !== data.category && current.status === 'PUBLISHED' && data.category !== 'TRAVEL';
      if (prepend) await this.prependPublished(db, id, galleryCategory(data.category));
      await db.mediaAsset.update({ where: { id }, data: { ...data, ...(prepend ? { sortOrder: 0 } : {}), revision: { increment: 1 } } });
      const { sortOrder: _sortOrder, ...shared } = data;
      await db.mediaAsset.updateMany({ where: { parentId: id }, data: { ...shared, revision: { increment: 1 } } });
      return { saved: true };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch(error => this.transactionError(error));
  }

  async status(id: string, revision: number, published: boolean) {
    return this.prisma.$transaction(async db => {
      await lockMedia(db, this.prisma.databaseSchema, [id]);
      const asset = await db.mediaAsset.findUnique({ where: { id } });
      if (!asset) throw new NotFoundException('Das Bild wurde nicht gefunden.');
      if (asset.parentId) throw new ConflictException('Dieses Bild bitte über seine Fotogruppe veröffentlichen oder zurücknehmen.');
      if (asset.category === 'TRAVEL') throw new BadRequestException('Reisebilder werden ausschliesslich mit ihrem Reisebericht veröffentlicht.');
      if (asset.revision !== revision) throw new ConflictException('Das Bild wurde zwischenzeitlich geändert. Bitte neu laden.');
      if (published && asset.status === 'DRAFT') {
        await this.prependPublished(db, id, asset.category);
        await db.mediaAsset.update({ where: { id }, data: { sortOrder: 0 } });
      }
      await db.mediaAsset.updateMany({
        where: { OR: [{ id }, { parentId: id }] },
        data: { status: published ? 'PUBLISHED' : 'DRAFT', publishedAt: published ? new Date() : null, revision: { increment: 1 } },
      });
      return { saved: true };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch(error => this.transactionError(error));
  }

  async delete(id: string, revision: number) {
    const removed = await this.prisma.$transaction(async (db) => {
      await lockMedia(db, this.prisma.databaseSchema, [id]);
      const asset = await db.mediaAsset.findUnique({ where: { id }, include: { children: { select: { storageKey: true } }, _count: { select: { reports: true } } } });
      if (!asset) throw new NotFoundException('Das Bild wurde nicht gefunden.');
      if (asset.parentId) throw new ConflictException('Dieses Bild bitte über seine Fotogruppe löschen.');
      if (asset.revision !== revision) throw new ConflictException('Das Bild wurde zwischenzeitlich geändert. Bitte neu laden.');
      if (asset.status !== 'DRAFT' || asset._count.reports) {
        throw new ConflictException('Vor dem Löschen Veröffentlichung zurücknehmen und Berichtszuordnungen entfernen.');
      }
      const result = await db.mediaAsset.deleteMany({ where: { id, revision, status: 'DRAFT', reports: { none: {} } } });
      if (!result.count) throw new ConflictException('Das Bild wurde zwischenzeitlich geändert. Bitte neu laden.');
      return [asset.storageKey, ...asset.children.map(child => child.storageKey)];
    }).catch(error => this.transactionError(error));
    const originals = new Set(removed);
    const keys = removed.flatMap(key => [key, key.replace(/\.webp$/, '-640.webp'), key.replace(/\.webp$/, '-1280.webp')]);
    try {
      await Promise.all(keys.map(async key => {
        try { await unlink(this.path(key)); }
        catch (error) {
          if (!originals.has(key) &&
            error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
          throw error;
        }
      }));
    }
    catch (error) {
      this.logger.error(`Bild ${id} ist aus der Datenbank entfernt, die Datei konnte nicht gelöscht werden.`, error);
      throw error;
    }
    return { deleted: true };
  }

  async image(id: string, publicOnly: boolean) {
    const asset = await this.prisma.mediaAsset.findFirst({
      where: { id, ...(publicOnly ? { status: 'PUBLISHED' as const, category: { in: ['DRAWING', 'SAMMY'] as ('DRAWING' | 'SAMMY')[] } } : {}) }, select: { storageKey: true },
    });
    if (!asset) throw new NotFoundException('Das Bild ist nicht verfügbar.');
    return readFile(this.path(asset.storageKey));
  }

  async reportImage(slug: string, id: string, width?: 640 | 1280) {
    const asset = await this.prisma.mediaAsset.findFirst({
      where: { id, category: 'TRAVEL', reports: { some: {
        ...publishedReportImage, report: { ...publishedReportImage.report, slug },
      } } },
      select: { storageKey: true },
    });
    if (!asset) throw new NotFoundException('Das Bild ist in diesem Bericht nicht verfügbar.');
    return width ? this.imageVariant(asset.storageKey, width) : readFile(this.path(asset.storageKey));
  }
}
