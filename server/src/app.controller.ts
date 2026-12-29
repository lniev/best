import { Controller, Get } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import { AppService } from './app.service.js';

const greetingSchema = z.string();

@ApiTags('app')
@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  @ApiOperation({ operationId: 'getHello', summary: 'Get the greeting' })
  @ApiProduces('text/html')
  @ApiOkResponse({
    standardSchema: greetingSchema,
    description: 'Greeting',
    example: 'Hello World!',
  })
  getHello(): string {
    return greetingSchema.parse(this.appService.getHello());
  }
}
