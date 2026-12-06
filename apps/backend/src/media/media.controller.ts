import { BadRequestException, Body, Controller, Get, Inject, Param, Post, Query, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Public } from '../auth/public.js';
import { pageNumber, record, reportVersion } from '../travel/travel.input.js';
import { MAX_UPLOAD_BYTES } from './image.js';
import { Multipart } from './multipart.js';
import { MediaService } from './media.service.js';
import { language } from '../language.js';
import { mediaId } from './media.input.js';

const revision = (body: unknown) => reportVersion(record(body, ['revision'])['revision']);
const imageResponse = (buffer: Buffer) => new StreamableFile(buffer, { type: 'image/webp', length: buffer.length });

@Controller('api/admin/media')
export class MediaController {
  constructor(@Inject(MediaService) private readonly media: MediaService) {}

  @Get()
  list(@Query('page') page: unknown, @Query('category') category: unknown) {
    return this.media.list(pageNumber(page), category);
  }

  @Get('order')
  order(@Query('category') category: unknown, @Query('page') page: unknown) {
    return this.media.order(category, pageNumber(page));
  }

  @Post('order/move')
  move(@Body() body: unknown) { return this.media.move(body); }

  @Post('group')
  group(@Body() body: unknown) { return this.media.group(body); }

  @Post(':id/photos')
  appendPhotos(@Param('id') id: string, @Body() body: unknown) { return this.media.appendPhotos(mediaId(id), body); }

  @Get(':id/image')
  async image(@Param('id') id: string) { return imageResponse(await this.media.image(mediaId(id), false)); }

  @Get(':id')
  get(@Param('id') id: string) { return this.media.get(mediaId(id)); }

  @Post()
  @Multipart()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 1, fieldSize: 32000, parts: 2 } }))
  upload(@UploadedFile() file: Express.Multer.File | undefined, @Body() body: Record<string, unknown>) {
    if (Object.keys(body).length !== 1 || typeof body['metadata'] !== 'string') {
      throw new BadRequestException('Nur eine Bilddatei und metadata sind erlaubt.');
    }
    let metadata: unknown;
    try { metadata = JSON.parse(body['metadata']); }
    catch { throw new BadRequestException('metadata muss gültiges JSON enthalten.'); }
    return this.media.upload(file, metadata);
  }

  @Post(':id/save')
  save(@Param('id') id: string, @Body() body: unknown) { return this.media.save(mediaId(id), body); }

  @Post(':id/publish')
  publish(@Param('id') id: string, @Body() body: unknown) { return this.media.status(mediaId(id), revision(body), true); }

  @Post(':id/unpublish')
  unpublish(@Param('id') id: string, @Body() body: unknown) { return this.media.status(mediaId(id), revision(body), false); }

  @Post(':id/delete')
  delete(@Param('id') id: string, @Body() body: unknown) { return this.media.delete(mediaId(id), revision(body)); }
}

@Public()
@Controller('api/public/media')
export class PublicMediaController {
  constructor(@Inject(MediaService) private readonly media: MediaService) {}

  @Get()
  list(@Query('page') page: unknown, @Query('category') category: unknown, @Query('lang') lang: unknown) {
    return this.media.list(pageNumber(page), category, true, language(lang));
  }

  @Get('latest')
  async latest(@Query('category') category: unknown, @Query('lang') lang: unknown) {
    return { image: await this.media.latestPublicPhoto(category, language(lang)) };
  }

  @Get(':id/image')
  async image(@Param('id') id: string) { return imageResponse(await this.media.image(mediaId(id), true)); }
}
