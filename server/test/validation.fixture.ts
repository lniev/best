import { createUserSchema, type CreateUserDto } from '@best/contracts';
import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  SerializeOptions,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';

const paramsSchema = z.object({ id: z.string().regex(/^[0-9]+$/) });
const querySchema = z.object({ limit: z.coerce.number().int().positive() });
const resultSchema = paramsSchema.extend(querySchema.shape);

@ApiTags('fixture')
@Controller('fixture')
export class ValidationFixtureController {
  calls = 0;

  save(body: CreateUserDto): unknown {
    return body;
  }

  @Post()
  @ApiOperation({ operationId: 'createFixture' })
  @ApiCreatedResponse({ standardSchema: createUserSchema })
  @SerializeOptions({ schema: createUserSchema })
  create(@Body({ schema: createUserSchema }) body: CreateUserDto) {
    this.calls++;
    return this.save(body);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getFixture' })
  @ApiOkResponse({ standardSchema: resultSchema })
  @SerializeOptions({ schema: resultSchema })
  get(
    @Param({ schema: paramsSchema }) params: z.infer<typeof paramsSchema>,
    @Query({ schema: querySchema }) query: z.infer<typeof querySchema>,
  ) {
    this.calls++;
    return { ...params, ...query };
  }
}
