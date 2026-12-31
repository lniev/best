import { writeFile } from 'node:fs/promises';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { runnerImport } from 'vite';

// Vite reads the project's decorator metadata settings without writing a build.
const {
  module: { ApiModule, API_PREFIX },
} = await runnerImport('./src/api.module.ts');
const app = await NestFactory.create(ApiModule, {
  preview: true,
  logger: false,
  abortOnError: false,
});

try {
  app.setGlobalPrefix(API_PREFIX);
  const config = new DocumentBuilder()
    .setTitle('Everon API')
    .setVersion('1.0')
    .addCookieAuth('best_refresh')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  await writeFile(
    new URL('../openapi.json', import.meta.url),
    JSON.stringify(document, null, 2) + '\n',
  );
} finally {
  await app.close();
}
