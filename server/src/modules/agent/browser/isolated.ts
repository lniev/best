import { randomUUID } from 'node:crypto';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Frame,
  type ElementHandle,
  type Response,
} from 'playwright-core';
import {
  Automation,
  AutomationError,
  type BrowserResult,
  type RunOptions,
} from '@best/browser-harness';
import {
  ISOLATED_BROWSER_ID,
  cloudComputerResultSchema,
  remoteBrowserActionSchema,
  type BrowserStep,
  type CloudComputerDevice,
} from '@best/contracts';
import type { CloudComputerTurn } from '../computer-use/broker.js';

type Config = { endpoint: string; origins: Set<string> };
// This endpoint belongs to a dedicated, egress-filtered worker. Never
// auto-discover a CDP listener or launch a browser inside the API process.
function config(): Config | undefined {
  const endpoint = process.env.BEST_BROWSER_CDP_URL?.trim();
  const url = endpoint && URL.parse(endpoint);
  if (
    !url ||
    url.username ||
    url.password ||
    (!['https:', 'wss:'].includes(url.protocol) &&
      !(
        ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) &&
        ['ws:', 'http:'].includes(url.protocol)
      ))
  )
    return;
  const values = (process.env.BEST_BROWSER_ORIGINS ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (
    !values.length ||
    values.some((v) => {
      const parsed = URL.parse(v);
      return (
        !parsed ||
        parsed.origin !== v ||
        !['http:', 'https:'].includes(parsed.protocol)
      );
    })
  )
    return;
  return { endpoint: url.href, origins: new Set(values) };
}
export function isolatedDevice(): CloudComputerDevice | undefined {
  if (config())
    return {
      id: ISOLATED_BROWSER_ID,
      kind: 'isolated',
      name: '独立云端浏览器',
    };
}
function allowed(raw: string, settings: Config) {
  const url = URL.parse(raw);
  return (
    !!url && !url.username && !url.password && settings.origins.has(url.origin)
  );
}
function address(raw: string) {
  const u = URL.parse(raw);
  return u
    ? u.origin + u.pathname.replace(/[^/]{24,}/g, '…').slice(0, 160)
    : '';
}

type Entry = { page: Page; responses: Map<string, Response>; logs: string[] };
let concurrent = 0;
const maxSessions = 8;

export function openIsolatedBrowser(signal: AbortSignal): CloudComputerTurn {
  const settings = config();
  if (!settings || signal.aborted || concurrent >= maxSessions)
    throw new Error('Browser unavailable');
  concurrent++;
  const stop = new AbortController();
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let closed = false,
    seq = 0;
  let selected: string | undefined;
  const tabs = new Map<string, Entry>();
  const refs = new Map<string, ElementHandle>();
  const frames = new Map<string, Frame>();
  let observedFrame: Frame | undefined;
  let changes = 0;
  function check() {
    if (closed || signal.aborted || stop.signal.aborted)
      throw new AutomationError('浏览器任务已停止。');
  }
  function clear() {
    for (const ref of refs.values()) void ref.dispose().catch(() => {});
    refs.clear();
    observedFrame = undefined;
  }
  function reset() {
    clear();
    frames.clear();
    changes++;
  }
  function close() {
    if (closed) return;
    closed = true;
    concurrent--;
    signal.removeEventListener('abort', abort);
    automation.dispose();
    reset();
    tabs.clear();
    const connection = browser;
    void Promise.resolve(context?.close())
      .catch(() => {})
      .finally(() => connection?.close().catch(() => {}));
  }
  function abort() {
    if (closed) return;
    close();
    stop.abort();
  }
  function add(page: Page) {
    if (tabs.size >= 8 || closed) {
      void page.close().catch(() => {});
      return;
    }
    const id = randomUUID();
    const entry: Entry = { page, responses: new Map(), logs: [] };
    tabs.set(id, entry);
    page.setDefaultTimeout(6000);
    page.on('framenavigated', (frame) => {
      if (frame.url() !== 'about:blank' && !allowed(frame.url(), settings!)) {
        abort();
        return;
      }
      if (selected === id) reset();
      if (frame === page.mainFrame()) {
        entry.responses.clear();
        entry.logs = [];
      }
    });
    page.on('response', (res) => {
      if (!allowed(res.url(), settings!)) return;
      if (entry.responses.size >= 45)
        entry.responses.delete(entry.responses.keys().next().value!);
      entry.responses.set('r' + ++seq, res);
    });
    page.on('console', (message) => {
      if (!['error', 'warning'].includes(message.type())) return;
      entry.logs.push(
        message.type() +
          ' ' +
          address(message.location().url) +
          ' 行 ' +
          message.location().lineNumber,
      );
      if (entry.logs.length > 15) entry.logs.shift();
    });
    page.on('close', () => {
      tabs.delete(id);
      if (id === selected) {
        selected = undefined;
        reset();
      }
    });
    page.on('crash', abort);
  }
  async function ensureContext() {
    if (context) return context;
    check();
    const connected = await chromium.connectOverCDP(settings!.endpoint, {
      timeout: 9000,
      noDefaults: true,
    });
    if (closed) {
      await connected.close();
      check();
    }
    browser = connected;
    connected.once('disconnected', abort);
    const ctx = await connected.newContext({
      acceptDownloads: false,
      serviceWorkers: 'block',
      permissions: [],
      viewport: { width: 1280, height: 800 },
      locale: 'zh-CN',
    });
    if (closed) {
      await ctx.close().catch(() => {});
      check();
    }
    context = ctx;
    ctx.on('page', add);
    await ctx.route('**/*', (route) => {
      const req = route.request();
      if (
        !allowed(req.url(), settings!) ||
        !['GET', 'HEAD', 'POST', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'].includes(
          req.method(),
        )
      )
        return route.abort();
      return route.continue();
    });
    await ctx.routeWebSocket(/.*/, (ws) => ws.close());
    check();
    return ctx;
  }
  async function read(page: Page, frame: Frame) {
    clear();
    if (!allowed(frame.url(), settings!))
      throw new AutomationError('网页不可用。');
    const epoch = changes;
    const snapshot = await frame.locator('body').innerText({ timeout: 3000 });
    const candidates = frame.locator(
      'button,a[href],input,textarea,select,[role=button],[role=option],[role=tab],[role=menuitem],summary',
    );
    const lines: string[] = [];
    const handles = (await candidates.elementHandles()).slice(0, 160);
    // Use the exact same element handles for discovery and subsequent writes.
    // A single CDP call obtains all labels rather than one round trip per node.
    const byText = await frame.evaluate(
      (nodes) =>
        nodes.map((el) => {
          if (!(el instanceof Element)) return null;
          if (
            el.closest(
              '[hidden],[inert],[data-private],[data-sensitive],[aria-hidden=true]',
            ) ||
            el.matches(':disabled') ||
            !el.checkVisibility()
          )
            return null;
          const attrs = [
            'name',
            'id',
            'aria-label',
            'placeholder',
            'type',
            'autocomplete',
          ]
            .map((a) => el.getAttribute(a))
            .join(' ');
          if (
            /password|file|hidden|passcode|secret|token|one-time-code|cc-|密码|密钥|验证码|信用卡/i.test(
              attrs,
            )
          )
            return null;
          const associated =
            el instanceof HTMLInputElement ||
            el instanceof HTMLSelectElement ||
            el instanceof HTMLTextAreaElement
              ? el.labels?.[0]
              : null;
          const caption =
            associated &&
            Array.from(associated.childNodes)
              .filter(
                (n) =>
                  n.nodeType === Node.TEXT_NODE ||
                  (n instanceof Element &&
                    !n.matches('input,select,textarea') &&
                    !n.querySelector('input,select,textarea')),
              )
              .map((n) => n.textContent)
              .join(' ')
              .trim()
              .replace(/[:：*\s]+$/, '');
          const name =
            el.getAttribute('aria-label') ||
            (el instanceof HTMLInputElement &&
            ['submit', 'button'].includes(el.type)
              ? el.value
              : '') ||
            caption ||
            el.getAttribute('placeholder') ||
            (el instanceof HTMLSelectElement ||
            el instanceof HTMLTextAreaElement
              ? null
              : el.textContent) ||
            el.id ||
            el.localName;
          // Clipped controls yield layout-only evidence, never text or field values.
          let clip: {
            horizontal: boolean;
            visible: number;
            content: number;
            overflow: string;
          } | null = null;
          if (
            el.matches(
              'button,a[href],[role=button],[role=tab],[role=menuitem],summary',
            ) &&
            !el.matches('input,textarea,select') &&
            !el.querySelector(
              'input,textarea,select,[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only]',
            ) &&
            !(el instanceof HTMLElement && el.isContentEditable) &&
            !el.querySelector('[data-private],[data-sensitive]')
          ) {
            const style = getComputedStyle(el);
            const wide =
              ['hidden', 'clip'].includes(style.overflowX) &&
              el.clientWidth > 0 &&
              el.scrollWidth > el.clientWidth;
            const tall =
              ['hidden', 'clip'].includes(style.overflowY) &&
              el.clientHeight > 0 &&
              el.scrollHeight > el.clientHeight;
            if (wide || tall)
              clip = wide
                ? {
                    horizontal: true,
                    visible: el.clientWidth,
                    content: el.scrollWidth,
                    overflow: style.overflowX,
                  }
                : {
                    horizontal: false,
                    visible: el.clientHeight,
                    content: el.scrollHeight,
                    overflow: style.overflowY,
                  };
          }
          return {
            label: name.trim().replace(/\s+/g, ' ').slice(0, 120),
            kind: el.matches(
              'input:not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=reset]),textarea',
            )
              ? '填写'
              : el.matches('select')
                ? '选择'
                : '点击',
            clip,
          };
        }),
      handles,
    );
    if (epoch !== changes || closed)
      throw new AutomationError('页面已变化，请重新读取。');
    const hints: string[] = [];
    for (const [i, h] of handles.entries()) {
      const item = byText[i];
      if (!item) {
        void h.dispose().catch(() => {});
        continue;
      }
      const ref = 'e' + ++seq;
      refs.set(ref, h);
      lines.push(ref + ' [' + item.kind + '] ' + item.label);
      if (item.clip && hints.length < 8)
        hints.push(
          '可能裁切 ' +
            ref +
            (item.clip.horizontal ? ' 可见宽 ' : ' 可见高 ') +
            item.clip.visible +
            'px、内容' +
            (item.clip.horizontal ? '宽 ' : '高 ') +
            item.clip.content +
            'px（' +
            (item.clip.horizontal ? '横向' : '纵向') +
            (item.clip.overflow === 'clip' ? '裁切' : '隐藏') +
            '），以截图为准',
        );
    }
    observedFrame = frame;
    return [
      await page.title(),
      address(frame.url()),
      '正文：' + snapshot.replace(/\s+/g, ' ').slice(0, 2600),
      ...hints,
      '操作元素：',
      ...lines,
    ]
      .join('\n')
      .slice(0, 9000);
  }
  async function perform(
    a: BrowserStep,
    options?: RunOptions,
  ): Promise<BrowserResult> {
    check();
    const { op, ref, text } = a;
    if (op === 'tabs') {
      const result = await Promise.all(
        [...tabs].map(async ([id, { page }]) =>
          [
            id,
            id === selected ? '当前' : '',
            address(page.url()),
            await page.title(),
          ].join(' '),
        ),
      );
      return result.join('\n') || '还没有网页，先用 open。';
    }
    if (op === 'open' || (op === 'navigate' && !selected)) {
      if (!text || !allowed(text, settings!))
        throw new AutomationError('请使用服务端已允许的站点。');
      if (tabs.size >= 8) throw new AutomationError('最多打开 8 个网页。');
      const ctx = await ensureContext();
      const page = await ctx.newPage();
      check();
      selected = [...tabs].find(([, entry]) => entry.page === page)?.[0];
      reset();
      await page.goto(text, { waitUntil: 'domcontentloaded', timeout: 12000 });
      check();
      return (
        '当前标签 ' + selected + ' ' + address(page.url()) + '，请 read 读取。'
      );
    }
    if (op === 'switch' || op === 'close') {
      const id = a.tab ?? selected;
      const tab = id && tabs.get(id);
      if (!tab) throw new AutomationError('标签已失效。');
      if (op === 'close') {
        await tab.page.close();
        return '标签已关闭。';
      }
      reset();
      selected = id;
      return '当前标签 ' + id;
    }
    const entry = selected && tabs.get(selected);
    if (!entry || !allowed(entry.page.url(), settings!))
      throw new AutomationError('请先打开或切换网页。');
    const { page, responses } = entry;
    const frame = a.frame ? frames.get(a.frame) : page.mainFrame();
    if (!frame || frame.isDetached() || !allowed(frame.url(), settings!))
      throw new AutomationError('子框架已失效。');
    if (op === 'frames') {
      frames.clear();
      for (const child of page.frames())
        if (child !== page.mainFrame() && allowed(child.url(), settings!))
          frames.set('f' + ++seq, child);
      return (
        [...frames].map(([id, f]) => id + ' ' + address(f.url())).join('\n') ||
        '没有子框架。'
      );
    }
    if (op === 'read') return read(page, frame);
    if (op === 'ax')
      return (await frame.locator('body').ariaSnapshot()).slice(0, 6800);
    if (op === 'network' || op === 'diagnostics')
      return (
        [
          ...entry.logs,
          ...[...responses].map(([id, r]) =>
            [id, r.status(), r.request().method(), address(r.url())].join(' '),
          ),
        ]
          .join('\n')
          .slice(-6500) || '暂无请求。'
      );
    if (op === 'response') {
      const res = responses.get(ref ?? '');
      if (!res) throw new AutomationError('请求编号已过期。');
      const mime = res.headers()['content-type']?.split(';')[0] ?? '';
      return JSON.stringify({
        status: res.status(),
        url: address(res.url()),
        mime,
        size: res.headers()['content-length'],
      });
    }
    if (
      op === 'navigate' ||
      op === 'back' ||
      op === 'forward' ||
      op === 'reload'
    ) {
      const options = { waitUntil: 'domcontentloaded' as const };
      if (op === 'navigate') {
        const url = URL.parse(text ?? '', page.url());
        if (!url || !allowed(url.href, settings!))
          throw new AutomationError('该地址不在允许范围内。');
        await page.goto(url.href, options);
      } else if (op === 'back') await page.goBack(options);
      else if (op === 'forward') await page.goForward(options);
      else await page.reload(options);
      reset();
      return '已导航，请重新读取。';
    }
    if (op === 'verify') {
      if (!text) throw new AutomationError('缺少验证文字。');
      return (await frame.locator('body').innerText()).includes(text)
        ? '验证通过'
        : '验证未通过';
    }
    if (op === 'wait') {
      const timeout = a.timeout ?? 5000;
      if (a.condition === 'load' || a.condition === 'idle')
        await page.waitForLoadState(
          a.condition === 'idle' ? 'networkidle' : 'load',
          { timeout },
        );
      else if (text)
        await frame
          .getByText(text)
          .first()
          .waitFor({
            state: a.condition === 'hidden' ? 'hidden' : 'visible',
            timeout,
          });
      else throw new AutomationError('缺少等待条件。');
      return '等待成功。';
    }
    if (op === 'screenshot') {
      if (
        a.full &&
        (await page
          .locator('body')
          .evaluate((el) => el.scrollWidth * el.scrollHeight)) > 16000000
      )
        throw new AutomationError('请缩小截图。');
      const bytes = await page.screenshot({
        type: 'jpeg',
        quality: 78,
        fullPage: a.full,
        mask: [
          page.locator('input[type=password],[data-private],[data-sensitive]'),
        ],
      });
      if (bytes.length > 4000000) throw new AutomationError('截图过大。');
      return {
        text: '已截取云端页面',
        image: { mimeType: 'image/jpeg', data: bytes.toString('base64') },
      };
    }
    if (op === 'scroll') {
      if (!text || !Number.isFinite(Number(text)))
        throw new AutomationError('请给出滚动距离。');
      await page.mouse.wheel(0, Math.max(-5000, Math.min(5000, Number(text))));
      return read(page, frame);
    }
    const handle = refs.get(ref ?? '');
    if (!handle || observedFrame !== frame)
      throw new AutomationError('请先 read 重新定位元素。');
    check();
    const verify = async () => {
      const fields = options?.confirm;
      if (!fields) return;
      const valid = await frame.evaluate(
        ({ controls, button, label }) => {
          if (
            label &&
            (!(button instanceof HTMLElement) ||
              !button.isConnected ||
              !button.matches(
                'button,[role=button],input[type=submit],input[type=button]',
              ) ||
              (
                button.getAttribute('aria-label') ||
                (button instanceof HTMLInputElement
                  ? button.value
                  : button.textContent) ||
                button.id ||
                ''
              )
                .trim()
                .replace(/\s+/g, ' ') !== label)
          )
            return false;
          return controls.every(({ element, value }) => {
            if (
              !(element instanceof HTMLElement) ||
              !element.isConnected ||
              !element.checkVisibility() ||
              element.matches(':disabled')
            )
              return false;
            if (element instanceof HTMLSelectElement)
              return (
                element.value === value ||
                element.selectedOptions[0]?.text.trim() === value
              );
            return (
              (element instanceof HTMLInputElement ||
                element instanceof HTMLTextAreaElement) &&
              element.value === value
            );
          });
        },
        {
          controls: fields.map((item) => ({
            element: refs.get(item.ref),
            value: item.text,
          })),
          button: handle,
          label: options?.submitLabel,
        },
      );
      check();
      if (!valid || observedFrame !== frame)
        throw new AutomationError('表单核对未通过，未提交。');
    };
    if (options?.submitLabel) await verify();
    if (op === 'inspect') return JSON.stringify(await handle.boundingBox());
    if (op === 'click') await handle.click();
    else if (op === 'doubleClick') await handle.dblclick();
    else if (op === 'rightClick') await handle.click({ button: 'right' });
    else if (op === 'hover') await handle.hover();
    else if (
      op === 'fill' &&
      text !== undefined &&
      (await handle.evaluate(
        (el) =>
          el instanceof Element &&
          el.matches(
            'textarea,input:not([type=password]):not([type=file]):not([type=hidden])',
          ),
      ))
    )
      await handle.fill(text);
    else if (op === 'select' && text)
      await handle.selectOption({ label: text });
    else if (
      op === 'press' &&
      text &&
      /^(Tab|Escape|Enter|Backspace|Arrow(Left|Right|Down|Up))$/.test(text)
    )
      await handle.press(text);
    else throw new AutomationError('云端隔离浏览器不支持此操作。');
    check();
    if (!options?.submitLabel) await verify();
    if (options?.compact) return '已执行。';
    return read(page, frame);
  }
  const automation = new Automation(
    perform,
    check,
    undefined,
    () => selected + ':' + changes,
  );
  signal.addEventListener('abort', abort, { once: true });
  return {
    browser: true,
    signal: stop.signal,
    close,
    async invoke(input, callSignal) {
      const parsed = remoteBrowserActionSchema.safeParse(input);
      if (!parsed.success || callSignal.aborted)
        throw new Error('Invalid browser operation');
      callSignal.addEventListener('abort', abort, { once: true });
      try {
        const result = await automation.execute(parsed.data);
        check();
        if (typeof result === 'string')
          return {
            ok: !result.startsWith('验证未通过'),
            text: result.slice(0, 11999),
          };
        return cloudComputerResultSchema.parse({
          ok: true,
          text: result.text.slice(0, 11999),
          image: result.image,
        });
      } catch (error) {
        return {
          ok: false,
          text:
            error instanceof AutomationError
              ? error.message
              : '网页操作未完成，请先重新读取页面，勿重复提交。',
        };
      } finally {
        callSignal.removeEventListener('abort', abort);
      }
    },
  };
}
