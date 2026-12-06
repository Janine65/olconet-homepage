import { BadRequestException, Controller, Get, Inject, Param, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../auth/public.js';
import { TravelService } from './travel.service.js';
import { pageNumber, reportId } from './travel.input.js';
import { MediaService } from '../media/media.service.js';
import { readSiteUrl, rss } from './rss.js';
import { language } from '../language.js';

@Public()
@Controller('api/public/reports')
export class PublicTravelController {
  private readonly site = readSiteUrl(process.env);
  constructor(@Inject(TravelService) private readonly reports: TravelService,
    @Inject(MediaService) private readonly media: MediaService) {}

  @Get()
  list(@Query('page') page: unknown, @Query('lang') lang: unknown) { return this.reports.list(pageNumber(page), true, language(lang)); }

  @Get('rss')
  async feed(@Res() response: Response, @Query('lang') value: unknown) {
    const lang = language(value);
    response.type('application/rss+xml').send(rss(await this.reports.feedItems(lang), this.site, lang));
  }

  @Get(':slug')
  get(@Param('slug') slug: string, @Query('lang') lang: unknown) { return this.reports.published(slug, language(lang)); }

  @Get(':slug/images/:id')
  async image(@Param('slug') slug: string, @Param('id') id: string, @Query('width') width: unknown) {
    const imageWidth: 640 | 1280 | undefined = width === '640' ? 640 : width === '1280' ? 1280 : undefined;
    if (width !== undefined && imageWidth === undefined) throw new BadRequestException('Bildbreite muss 640 oder 1280 Pixel sein.');
    return new StreamableFile(await this.media.reportImage(slug, reportId(id), imageWidth),
      { type: 'image/webp' });
  }
}
