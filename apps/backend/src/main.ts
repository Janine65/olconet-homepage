import 'reflect-metadata';
import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { ConfigurationError, readConfig } from './config.js';
import { readAuthConfig } from './auth/auth.config.js';
import { configureHttp } from './http.js';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { readSiteUrl } from './travel/rss.js';

async function bootstrap() {
  const { port } = readConfig(process.env);
  readAuthConfig(process.env);
  readSiteUrl(process.env);
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  configureHttp(app);
  app.disable('x-powered-by');
  app.enableShutdownHooks();
  await app.listen(port, '0.0.0.0');
}

bootstrap().catch((error: unknown) => {
  // Verbindungs-URLs können Zugangsdaten enthalten und werden nicht protokolliert.
  Logger.error(error instanceof ConfigurationError
    ? error.message
    : 'Backend-Start fehlgeschlagen. Konfiguration und Laufzeitumgebung prüfen.');
  process.exitCode = 1;
});
