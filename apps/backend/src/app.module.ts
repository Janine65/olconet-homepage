import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { PrismaService } from './prisma.service.js';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AdminController } from './admin.controller.js';
import { HttpErrorFilter } from './http-error.filter.js';
import { TravelService } from './travel/travel.service.js';
import { TravelController } from './travel/travel.controller.js';
import { PublicTravelController } from './travel/public-travel.controller.js';
import { MediaService } from './media/media.service.js';
import { MediaController, PublicMediaController } from './media/media.controller.js';
import { VisitorsController } from './visitors.controller.js';
import { GeoIpService, VisitorAnalyticsService } from './visitor-analytics.service.js';
import { ContactController } from './contact.controller.js';
import { ContactService } from './contact.service.js';

@Module({
  controllers: [HealthController, AuthController, AdminController, TravelController, PublicTravelController, MediaController, PublicMediaController, VisitorsController, ContactController],
  providers: [
    PrismaService, AuthService, TravelService, MediaService, GeoIpService, VisitorAnalyticsService, ContactService,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: HttpErrorFilter },
  ],
})
export class AppModule {}
