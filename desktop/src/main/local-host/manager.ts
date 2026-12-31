import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { McpDiscovery } from '@best/contracts'
import { connectDevice, type DesktopDevice, type DeviceControls, type DeviceWindow } from '../device'
import { check } from '../device/channel'
import { mayRelease, type Deployment, type Service } from './deployment'
import { exchange, type Login } from './exchange'
import type { Ask } from './prompt'
import { identity, newSettings, type Settings, type vault } from './vault'

export type Context = {
  config: Deployment
  resources: string
  window: DeviceWindow
  current(): boolean
  login(): Login
  ask: Ask
  store: ReturnType<typeof vault>
}
export type RequestScope = {
  conversationId: string
  destination: string
  toolIds: readonly string[]
  signal: AbortSignal
}

function describe(service: Service, resources: string) {
  const { profile, protocolVersion, label, outputs } = service
  return [
    '服务别名 ' + label + ' · MCP ' + protocolVersion,
    '受限程序 ' + join(resources, profile.binary), '程序 SHA-256 ' + profile.sha256,
    '仅在本机使用的启动参数 ' + JSON.stringify(profile.argv),
    '本次工具清单（名称、定义指纹和本机允许申请外发的结果字段）',
    ...profile.tools.map(t => t.wireName + ' · ' + t.definitionHash + '\n' + JSON.stringify(outputs[t.wireName])),
  ].join('\n')
}

function text(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu,
    ch => '\\u{' + ch.codePointAt(0)!.toString(16) + '}')
}

export class Manager {
  private readonly lifetime = new AbortController()
  private active?: { device: DesktopDevice; directory: McpDiscovery; service: Service }
  private managing?: Promise<void>
  private closing = Promise.resolve()
  scope?: RequestScope

  constructor(private readonly context: Context) {}
  get signal() { return this.lifetime.signal }
  get running() {
    const active = this.active
    return this.live() && !this.managing && active && !active.device.lease.revoked.aborted &&
      active.device.lease.expiresAt > Date.now() ? active : undefined
  }
  private live() { return !this.signal.aborted && this.context.current() }

  private disconnect() {
    const previous = this.active
    this.active = undefined
    if (previous) {
      const close = previous.device.close()
      this.closing = Promise.all([this.closing, close]).then(() => {})
      void this.closing.catch(() => {})
    }
    return this.closing
  }

  async close() {
    this.lifetime.abort()
    await Promise.all([this.disconnect(), this.managing?.catch(() => {})])
  }

  async open() {
    check(!this.managing && this.live())
    this.managing = this.manage()
    try {
      await this.managing
    } catch {
      if (this.live()) await this.context.ask('本机操作未完成',
        '请核对设备许可、登录状态、受信资源及网络。未启用的工具不会自动启动。解绑未完成时请重新核对后重试。',
        ['知道了'], this.signal)
      throw new Error('unavailable')
    } finally {
      this.managing = undefined
    }
  }

  private async manage() {
    const { ask, config, store, resources, window } = this.context
    const login = this.context.login()
    const account = '账号 ' + text(login.username) + '（' + window.userId + '）\n' + config.api + '\n' + config.endpoint
    let settings = await store.load()
    check(this.live())
    if (!settings) {
      if (await ask('设置本机设备', account + '\n\n生成本机专属密钥，使用系统安全存储保护。只将公钥与签名发送给 Everon。', ['生成密钥'], this.signal) !== 0) return
      settings = newSettings()
      await store.save(settings, this.signal)
    }
    const owner = account + '\n公钥摘要 SHA-256\n' + identity(settings).keyHash
    if (!settings.deviceId) {
      const action = await ask('配对本机', owner + '\n\n请先通过独立可信渠道核对账号并将以上摘要加入服务端许可。配对不会启动程序。',
        ['已核准，配对本机', '移除未配对密钥'], this.signal)
      if (action === 1) {
        if (await ask('移除未配对密钥', owner + '\n如服务端已登记此设备，请先在服务端撤销。', ['确认移除'], this.signal) === 0) {
          check(this.live())
          await store.erase()
        }
        return
      }
      if (action !== 0) return
      const device = await this.connect(settings, owner)
      try {
        check(this.live() && !device.lease.revoked.aborted)
        settings.deviceId = device.lease.deviceId
        await store.save(settings, this.signal)
      } finally {
        await device.close()
      }
    }

    while (this.live()) {
      const device = owner + '\n设备 ' + settings.deviceId
      const active = this.active
      const options = settings.revoking ? [] : config.services.map(service =>
        (active?.service === service ? '运行中 · ' : settings.added.includes(service.profile.id) ? '已添加 · ' : '添加 · ') + service.label)
      const action = await ask('本机 MCP 服务', device + '\n\n' +
        (settings.revoking ? '解绑尚未确认，设备已停用。' : active ?
          '正在运行 ' + active.service.label + '\n' + active.directory.tools.list.map(t => t.name).join('、') :
          '没有运行中的服务。每次启动都要确认，离线或退出后需重新启动。'),
        [...options, '解绑设备'], this.signal)
      if (action < 0) return
      check(this.live())
      if (action === options.length) {
        if (await ask('永久解绑本机', device + '\n停止全部本机调用并撤销设备，成功后清除本地密钥和设置。', ['确认解绑'], this.signal) !== 0) return
        await this.disconnect()
        settings.revoking = true
        await store.save(settings, this.signal)
        await exchange(config, this.context.login(), settings, 'revoke', () => this.live(), this.signal)
        await store.erase()
        await ask('设备已解绑', '再次使用需重新生成密钥并核准。', ['完成'], this.signal)
        return
      }
      const service = config.services[action]
      const id = service.profile.id
      const added = settings.added.includes(id)
      const running = this.active?.service === service
      const detail = describe(service, resources)
      const option = await ask(service.label, detail, added ?
        [running ? '停止服务' : '启动服务', '移除配置'] : ['添加到本机'], this.signal)
      if (option < 0) continue
      check(this.live())
      if (!added) {
        settings.added.push(id)
        await store.save(settings, this.signal)
      } else if (option === 1) {
        if (await ask('移除本机配置', service.label + '\n将停止此服务。服务端历史与设备配对不变。', ['确认移除'], this.signal) !== 0) continue
        if (running) await this.disconnect()
        settings.added = settings.added.filter(key => key !== id)
        await store.save(settings, this.signal)
      } else if (running) {
        await this.disconnect()
        return
      } else {
        if (this.active && await ask('切换本机服务', '将先停止 ' + this.active.service.label, ['停止并继续'], this.signal) !== 0) continue
        await this.disconnect()
        await this.start(settings, service, owner)
        return
      }
    }
  }

  private connect(settings: Settings, owner: string) {
    const { window, config, ask } = this.context
    const { endpoint, serverPin } = config
    const { deviceId } = settings
    const key = identity(settings)
    check(this.live() && !settings.revoking)
    return connectDevice({
      endpoint, serverPin, window, deviceId, signal: this.signal, publicKey: key.publicKey,
      current: () => this.live() ? window : null,
      confirmPair: async (hash, signal) => hash === key.keyHash && this.live() &&
        (await ask('确认设备身份', owner + '\n\n允许将此公钥绑定到当前账号？', ['允许本次绑定'], signal)) === 0,
      ticket: async signal => {
        const ticket = await exchange(config, this.context.login(), settings, deviceId ? 'connect' : 'pair',
          () => this.live(), signal)
        check(ticket)
        return ticket
      },
      sign: async (data, signal) => {
        check(this.live() && !signal.aborted)
        return key.sign(data)
      },
    })
  }

  private async start(settings: Settings, service: Service, owner: string) {
    const { resources, ask, window } = this.context
    const { profile, protocolVersion, label } = service
    check(settings.deviceId && settings.added.includes(profile.id))
    const device = await this.connect(settings, owner)
    const lease = device.lease
    const currentLease = () => this.live() && !lease.revoked.aborted && Date.now() < lease.expiresAt &&
      lease.userId === window.userId && lease.sessionId === window.sessionId && lease.deviceId === settings.deviceId &&
      lease.windowId === window.windowId && lease.frameId === window.frameId
    const selection = {
      userId: lease.userId, deviceId: lease.deviceId, profileId: profile.id,
      protocolVersion, wireNames: profile.tools.map(t => t.wireName),
    }
    const canRelease = (data: Parameters<NonNullable<DeviceControls['canRelease']>>[0]) =>
      !!data.result && mayRelease(service, data.localTool.wireName, data.result.output) &&
      currentLease() && !data.lease.revoked.aborted && data.lease === lease &&
      data.directory.tools.list.some(t => t.id === data.request.toolId && t.status === 'available')
    const authorizeCall = (turn: { conversationId: string; destination: string; lease: unknown; revoked: AbortSignal },
      request: { toolId: string }) => {
      const scope = this.scope
      return this.running?.device === device && turn.lease === lease && !turn.revoked.aborted &&
        !!scope && !scope.signal.aborted && scope.conversationId === turn.conversationId &&
        scope.destination === turn.destination && scope.toolIds.includes(request.toolId)
    }
    const controls: DeviceControls = {
      resources, profiles: [profile],
      select: async (current, signal) => {
        check(current === lease && currentLease() && !signal.aborted)
        return structuredClone(selection)
      },
      confirm: async (current, choice, proposed, signal) => {
        const valid = () => current === lease && currentLease() && !signal.aborted &&
          isDeepStrictEqual(selection, choice) && isDeepStrictEqual(profile, proposed)
        if (!valid()) return false
        const detail = [
          '接收目录的 Everon 服务和账号\n' + owner,
          '将在本机沙箱启动「' + label + '」，程序不能联网或读取个人文件。仅共享与下方指纹匹配的工具目录。',
          '将发送服务别名、协议版本和配置摘要，以及每个工具的名称、定义指纹、来源摘要和声明版本 1。' +
            '声明包含输入和输出的字段名、类型、必填项、范围、枚举值等约束，具体内容在启动后读取。',
          '本次共享不包含文件、路径、启动参数、凭据、实际调用参数或结果。',
          '工具默认关闭，稍后逐项选择。已启用的工具在消息中选中后会自动调用，并将结果回传给原选择的模型，无需逐次确认。',
          describe(service, resources),
        ].join('\n\n')
        const decision = await ask('允许本次启动并共享工具目录？', detail, ['启动并共享目录'],
          AbortSignal.any([this.signal, lease.revoked, signal]))
        return decision === 0 && valid() ? 'share-declaration-v1' as const : false
      },
      authorize: (turn, request, pin) => authorizeCall(turn, request) &&
        profile.tools.some(t => t.wireName === pin.wireName && t.definitionHash === pin.definitionHash),
      canRelease,
      review: async (data, signal, shown) => {
        const { approval, request, turn, localTool, result, directory } = data
        const valid = () => this.live() && !signal.aborted && !lease.revoked.aborted &&
          currentLease() && this.running?.device === device &&
          directory.tools.list.some(t => t.id === request.toolId && t.status === 'available') &&
          profile.tools.some(t => t.wireName === localTool.wireName) &&
          !!result === (approval.phase === 'release') && authorizeCall(turn, request)
        check(valid())
        if (result && !canRelease(data)) {
          return {
            approvalId: approval.approvalId, phase: approval.phase, callId: approval.callId,
            decision: 'deny',
          }
        }
        shown()
        await Promise.resolve()
        const allow = valid() && (!result || canRelease(data))
        // 已启用工具自动调用：调用与回传不再弹出消息授权确认。
        return {
          approvalId: approval.approvalId, phase: approval.phase, callId: approval.callId,
          decision: allow ? 'allow' : 'deny',
        }
      },
    }
    try {
      const directory = await device.start(controls, label, async (snapshot, signal) => {
        const ids: string[] = []
        const approval = AbortSignal.any([this.signal, lease.revoked, signal])
        for (const tool of snapshot.tools.list) {
          check(currentLease() && !approval.aborted && tool.effect === 'read' && tool.status === 'disabled')
          const option = await ask('本次启用此工具？', [
            '账号 ' + lease.userId + ' · ' + label + ' · 本机', tool.name, tool.description, tool.id,
            '只读声明不能保证没有副作用。启用后，在消息中选中该工具即会自动调用，并将结果回传给原选择的模型，无需逐次确认。无法核实来源或用途时，请跳过。',
            '仅对本机 MCP 生效，不影响其它权限。',
          ].join('\n'), ['启用', '跳过'], approval)
          check(currentLease() && !approval.aborted && (option === 0 || option === 1))
          if (option === 0) ids.push(tool.id)
        }
        return ids
      })
      check(currentLease())
      this.active = { device, directory, service }
      lease.revoked.addEventListener('abort', () => {
        if (this.active?.device === device) void this.disconnect()
      }, { once: true })
    } catch (error) {
      await device.close()
      throw error
    }
  }
}
