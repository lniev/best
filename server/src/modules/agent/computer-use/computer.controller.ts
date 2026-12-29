import {
  ErrorCode,
  cloudComputerDeviceListSchema,
  cloudComputerDeviceSchema,
  cloudProjectDeviceSchema,
  cloudComputerPollSchema,
  cloudComputerReplySchema,
  type CloudComputerDeviceList,
  type CloudComputerPoll,
  errorResponseSchema,
  successResponseSchema,
} from '@best/contracts';
import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  SerializeOptions,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExcludeEndpoint,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import {
  AuthSessionLifecycle,
  type AuthLogin,
} from '../../auth/auth-session-lifecycle.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import { isolatedDevice } from '../browser/isolated.js';
import { CloudComputerBroker } from './broker.js';

const OK_SCHEMA = z.strictObject({ ok: z.literal(true) });
const connectBodySchema = z
  .strictObject({
    id: cloudComputerDeviceSchema.shape.id,
    name: cloudComputerDeviceSchema.shape.name,
    kind: z.literal('browser').optional(),
  })
  .or(cloudProjectDeviceSchema);
const emptyBodySchema = z.strictObject({});
const cancelBodySchema = z.strictObject({
  assistantId: cloudComputerDeviceSchema.shape.id,
});
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const canonicalKey = (value: string): boolean =>
  KEY_PATTERN.test(value) &&
  Buffer.from(value, 'base64url').toString('base64url') === value;

function singleHeader(request: Request, name: string): string {
  const values = request.headersDistinct[name];
  if (values?.length !== 1) throw new BusinessException(ErrorCode.FORBIDDEN);
  return values[0] ?? '';
}

function deviceHeaders(request: Request): { id: string; key: string } {
  if (!/^Bearer \S+$/i.test(singleHeader(request, 'authorization')))
    throw new BusinessException(ErrorCode.FORBIDDEN);
  const id = singleHeader(request, 'x-best-computer-id');
  const key = singleHeader(request, 'x-best-computer-key');
  if (
    !cloudComputerDeviceSchema.shape.id.safeParse(id).success ||
    !canonicalKey(key)
  )
    throw new BusinessException(ErrorCode.FORBIDDEN);
  return { id, key };
}

function responseSignal(response: Response): AbortSignal {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (response.destroyed || response.writableFinished || response.writableEnded)
    stop();
  else response.once('close', stop);
  return controller.signal;
}

@ApiTags('agent')
@ApiBearerAuth()
@ApiUnauthorizedResponse({
  description: '缺少访问令牌、令牌无效或过期、账号不存在或已停用',
  standardSchema: errorResponseSchema.omit({ errors: true }).extend({
    code: z.literal([
      ErrorCode.UNAUTHORIZED,
      ErrorCode.TOKEN_INVALID,
      ErrorCode.TOKEN_EXPIRED,
    ]),
  }),
})
@UseGuards(JwtAuthGuard)
@Controller('agent/computer-use')
export class ComputerController {
  constructor(
    @Inject(CloudComputerBroker) private readonly broker: CloudComputerBroker,
    @Inject(AuthSessionLifecycle)
    private readonly sessions: AuthSessionLifecycle,
  ) {}

  @Get('devices')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listComputerDevices',
    summary: '列出本人在线的云电脑',
  })
  @ApiOkResponse({
    standardSchema: successResponseSchema(cloudComputerDeviceListSchema),
  })
  @SerializeOptions({ schema: cloudComputerDeviceListSchema })
  async list(@Req() request: Request): Promise<CloudComputerDeviceList> {
    const login = await this.login(request);
    const devices = this.broker.list(login.userId);
    const isolated = isolatedDevice();
    if (isolated) devices.list.push(isolated);
    return devices;
  }

  @Post('connect')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiExcludeEndpoint()
  @SerializeOptions({ schema: OK_SCHEMA })
  async connect(@Req() request: Request) {
    const { id, key } = deviceHeaders(request);
    const parsed = connectBodySchema.safeParse(request.body);
    if (!parsed.success || parsed.data.id !== id)
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const login = await this.login(request);
    const lifetime = new AbortController();
    const watcher = this.sessions.watch(login, lifetime.signal);
    if (watcher.aborted) {
      lifetime.abort();
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    }
    watcher.addEventListener(
      'abort',
      () => {
        if (lifetime.signal.aborted) return;
        lifetime.abort();
        try {
          this.broker.disconnect(login, id, key);
        } catch {
          /* 注销清理失败不阻断中止 */
        }
      },
      { once: true },
    );
    try {
      this.broker.register(login, parsed.data, key, () => lifetime.abort());
    } catch (error) {
      lifetime.abort();
      throw error;
    }
    return { ok: true };
  }

  @Post('poll')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiExcludeEndpoint()
  @SerializeOptions({ schema: cloudComputerPollSchema })
  async poll(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CloudComputerPoll> {
    if (!emptyBodySchema.safeParse(request.body).success)
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const { id, key } = deviceHeaders(request);
    const login = await this.login(request);
    const signal = responseSignal(response);
    return this.broker.poll(login, id, key, signal);
  }

  @Post('reply')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiExcludeEndpoint()
  @SerializeOptions({ schema: OK_SCHEMA })
  async reply(@Req() request: Request) {
    const parsed = cloudComputerReplySchema.safeParse(request.body);
    if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const { id, key } = deviceHeaders(request);
    const login = await this.login(request);
    this.broker.reply(login, id, key, parsed.data);
    return { ok: true };
  }

  @Post('disconnect')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiExcludeEndpoint()
  @SerializeOptions({ schema: OK_SCHEMA })
  async disconnect(@Req() request: Request) {
    if (!emptyBodySchema.safeParse(request.body).success)
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const { id, key } = deviceHeaders(request);
    const login = await this.login(request);
    this.broker.disconnect(login, id, key);
    return { ok: true };
  }

  @Post('cancel')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiExcludeEndpoint()
  @SerializeOptions({ schema: OK_SCHEMA })
  async cancel(@Req() request: Request) {
    const parsed = cancelBodySchema.safeParse(request.body);
    if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const { id, key } = deviceHeaders(request);
    const login = await this.login(request);
    this.broker.cancel(login, id, key, parsed.data.assistantId);
    return { ok: true };
  }

  private async login(request: Request): Promise<AuthLogin> {
    const login = await this.sessions.current(request);
    if (!login) throw new BusinessException(ErrorCode.TOKEN_INVALID);
    return login;
  }
}
