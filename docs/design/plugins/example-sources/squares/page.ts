import {
  connect,
  type PluginSdkClient,
  type PluginTaskResultPage,
  type PluginTaskSnapshot,
} from '@best/plugin-sdk';

const target = 'math.squares';
const labels = {
  queued: '已排队',
  running: '正在计算',
  waiting_user: '等待本人确认',
  cancelling: '正在停止',
  succeeded: '计算完成',
  failed: '计算失败',
  cancelled: '已停止',
  interrupted: '计算中断',
} satisfies Record<PluginTaskSnapshot['state'], string>;

// The runner only provides text, textarea values and click/input handlers.
const node = (id: string) => document.getElementById(id)!;
function text(id: string, value: string) {
  const element = node(id);
  if (element.textContent !== value) element.textContent = value;
}

async function open(best: PluginSdkClient) {
  const context = await best.context.get();
  const can = (action: string) =>
    context.capabilities.some(
      (capability) =>
        capability.action === action && capability.target === target,
    );
  text('dark', context.theme === 'dark' ? 'dark' : '');
  if (!can('tasks.observe') || (!context.taskId && !can('services.call'))) {
    text('status', '平方计算暂不可用');
    text('notice', '当前环境未提供此能力，或此页面没有所需权限。');
    return;
  }

  let taskId = context.taskId;
  let current: PluginTaskSnapshot | undefined;
  let pending: string | undefined;
  let detach: (() => void) | undefined;
  let page: PluginTaskResultPage | undefined;
  let busy = false;
  let blocked = false;
  let notice = '';

  function render() {
    const state = current?.state;
    const expired =
      current?.state === 'succeeded' && current.result === 'expired';
    const running =
      state === 'running' || state === 'queued' || state === 'waiting_user';
    const finished = !!state && !running && state !== 'cancelling';
    const progress = current?.progress;
    const items = page?.items ?? [];
    let status = '准备就绪';
    let hint = '';
    if (blocked) status = '当前页面不可用';
    else if (pending) status = busy ? '正在核对受理状态' : '受理状态待核实';
    else if (expired) status = '结果已过期';
    else if (state) status = labels[state];
    else if (taskId) status = '正在恢复任务';
    if (pending) hint = '请留意 Best 的确认提示。未收到回执时，请查询原请求。';
    if (state === 'waiting_user') hint = '请在 Best 的任务面板中确认是否继续。';
    if (current?.state === 'failed') hint = current.error.message;
    if (state === 'interrupted') hint = '任务未能继续，未自动重新执行。';
    if (state === 'succeeded' && !can('tasks.readResult'))
      hint = '当前页面没有读取结果的权限。';
    if (expired) hint = '本次结果已清理，无法继续查看。';

    text('status', status);
    text(
      'progress',
      progress ? `${progress.completed} / ${progress.total}` : '',
    );
    text('notice', notice || hint);
    text('start', !blocked && !taskId && !pending ? '开始计算' : '');
    text(
      'refresh',
      pending ? '查询受理状态' : taskId && !finished ? '刷新状态' : '',
    );
    text('stop', running && can('tasks.cancel') ? '停止计算' : '');
    text('reset', finished && !context.taskId ? '新计算' : '');
    text(
      'read',
      state === 'succeeded' && !expired && !page && can('tasks.readResult')
        ? '查看结果'
        : '',
    );
    text(
      'items',
      items.map((item) => `${item.index}² = ${item.square}`).join('\n'),
    );
    text(
      'range',
      items.length
        ? `第 ${items[0].index}–${items[items.length - 1].index} 项`
        : '',
    );
    text('first', items.length && items[0].index > 1 ? '回到首页' : '');
    text('next', page?.nextCursor ? '下一页' : '');
  }

  function clear() {
    detach?.();
    detach = undefined;
    taskId = undefined;
    current = undefined;
    page = undefined;
    pending = undefined;
  }

  function update(snapshot: PluginTaskSnapshot) {
    if (snapshot.taskId !== taskId || (current && snapshot.seq <= current.seq))
      return;
    current = snapshot;
    if (snapshot.state !== 'succeeded' || snapshot.result !== 'available')
      page = undefined;
    notice = '';
    render();
  }

  async function follow(id: string) {
    taskId = id;
    const snapshot = await best.tasks.get({ taskId: id });
    update(snapshot);
    detach?.();
    detach = best.tasks.subscribe(
      { taskId: id, after: current?.seq ?? snapshot.seq },
      update,
    );
  }

  async function checkReceipt() {
    if (!pending) return;
    const receipt = await best.tasks.lookup({ target, requestId: pending });
    if (receipt.status === 'unknown') return;
    pending = undefined;
    if (receipt.status === 'accepted') await follow(receipt.task.taskId);
    else notice = '请求未受理。如需计算，请再次点击开始。';
  }

  async function start() {
    if (taskId || pending || context.taskId) return;
    const value = (node('count') as HTMLTextAreaElement).value.trim();
    if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 10000) {
      notice = '请输入 1 至 10000 的整数。';
      return;
    }
    pending = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    render();
    let accepted: PluginTaskSnapshot;
    try {
      accepted = await best.services.call({
        target,
        input: { count: Number(value) },
        requestId: pending,
      });
    } catch (error) {
      if (best.errors.is(error, 'TIMEOUT')) return checkReceipt();
      if (!best.errors.is(error, 'DISCONNECTED')) pending = undefined;
      throw error;
    }
    pending = undefined;
    taskId = accepted.taskId;
    update(accepted);
    await follow(taskId);
  }

  async function read(cursor?: string) {
    const snapshot = current;
    if (snapshot?.state !== 'succeeded' || snapshot.result !== 'available')
      return;
    const result = await best.tasks.readResult({
      taskId: snapshot.taskId,
      cursor,
      limit: 20,
    });
    // Clearing results can overtake a page request on the same connection.
    if (snapshot !== current) return;
    page = result;
    if (!page.items.length) notice = '当前没有可显示的结果。';
  }

  async function run(action: () => Promise<void> | void) {
    if (blocked || busy) return;
    busy = true;
    notice = '';
    try {
      await action();
    } catch (error) {
      if (best.errors.is(error, 'TIMEOUT')) {
        // A local timer is outside the runner's write batch. Keep the
        // existing refresh control; the next click can query again.
        busy = false;
        return;
      }
      if (
        best.errors.is(error, 'RESULT_EXPIRED') &&
        current?.state === 'succeeded'
      ) {
        page = undefined;
        current = { ...current, result: 'expired' };
      } else if (
        best.errors.is(error, 'DISCONNECTED') ||
        best.errors.is(error, 'ACCESS_REVOKED') ||
        best.errors.is(error, 'STALE_CONTEXT') ||
        best.errors.is(error, 'UNSUPPORTED')
      ) {
        clear();
        blocked = true;
        notice = '当前连接或计算能力不可用，请从 Best 重新打开。';
      } else {
        page = undefined;
        notice = best.errors.message(error);
      }
    }
    busy = false;
    render();
  }

  function bind(id: string, action: () => Promise<void> | void) {
    const button = node(id);
    button.addEventListener('click', () => {
      if (button.textContent) void run(action);
    });
  }

  bind('start', start);
  bind('refresh', () =>
    pending ? checkReceipt() : taskId ? follow(taskId) : undefined,
  );
  bind('stop', async () => {
    if (taskId) update(await best.tasks.cancel({ taskId }));
  });
  bind('read', () => read());
  bind('first', () => read());
  bind('next', () => (page?.nextCursor ? read(page.nextCursor) : undefined));
  bind('reset', clear);

  render();
  const resume = context.taskId;
  if (resume) await run(() => follow(resume));
}

void connect({ sdkMajor: 1 })
  .then(open)
  .catch((error: unknown) => {
    // The host owns the handshake deadline and closes a timed-out view.
    if (error instanceof Error && 'code' in error && error.code === 'TIMEOUT')
      return;
    text('status', '无法连接 Best');
    text('notice', '请从支持此插件的 Best 工作区打开。');
  });
