# @best/plugin-sdk

仅供声明了 `sdkMajor: 1`、受控操作和对应视图权限的包内页面使用。宿主负责注入连接、核权和确认。普通静态页和独立站点没有连接。当前 `files.selectRead` 和 `reader.compare` 返回 `UNSUPPORTED`，`math.squares` 也需要宿主实际注册。

在工作区构建此包后，把页面入口和 SDK 一起打成普通脚本。例如已有 esbuild 时运行 `esbuild page.ts --bundle --platform=browser --format=iife --target=es2022 --minify --outfile=ui/main.js`，再用 `<script src="./main.js"></script>` 引入。页面提供按钮 `go` 和文本节点 `status`。下例仅用运行器提供的虚拟节点。

```ts
import { connect, type PluginTaskSnapshot } from '@best/plugin-sdk';

const status = document.getElementById('status')!;
const show = (task: PluginTaskSnapshot) => {
  status.textContent = task.state;
};

async function start() {
  const best = await connect({ sdkMajor: 1 });
  const { taskId } = await best.context.get();
  const target = 'math.squares';
  let busy = false;
  let pending: string | undefined;
  let detach = () => {};

  async function follow(taskId: string) {
    detach();
    const task = await best.tasks.get({ taskId });
    show(task);
    detach = best.tasks.subscribe({ taskId, after: task.seq }, show);
  }

  if (taskId) await follow(taskId);
  document.getElementById('go')!.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    try {
      if (pending) {
        const receipt = await best.tasks.lookup({ target, requestId: pending });
        if (receipt.status === 'unknown') {
          status.textContent = '受理状态待核实';
          return;
        }
        pending = undefined;
        if (receipt.status === 'accepted') await follow(receipt.task.taskId);
        else status.textContent = '未受理';
        return;
      }
      const requestId = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, '0'),
      ).join('');
      let task: PluginTaskSnapshot;
      try {
        task = await best.services.call({
          target,
          requestId,
          input: { count: 4 },
        });
      } catch (error) {
        if (
          best.errors.is(error, 'TIMEOUT') ||
          best.errors.is(error, 'DISCONNECTED')
        ) {
          pending = requestId;
        }
        throw error;
      }
      await follow(task.taskId);
    } catch (error) {
      status.textContent = best.errors.message(error);
    } finally {
      busy = false;
    }
  });
}

void start().catch(() => {
  status.textContent = '无法连接或恢复任务';
});
```

一个视图只连接一次。未收到受理回执时保留原请求号，后续点击先查询，不自动重发。视图已销毁且号码丢失时从宿主任务列表恢复。主动退出时调用 `best.disconnect()`，取消订阅或断开连接不会停止已受理任务。本人明确要求停止时调用 `best.tasks.cancel({ taskId })`，以最终快照为准。仅成功且结果可用时通过 `best.tasks.readResult({ taskId })` 逐页读取。

## 桌面工作区

SDK 目录包需先在聊天中选择已授权的项目，再打开插件。Web 没有桌面权限。

- 授权按已登录账号、项目、插件安装版本及每项能力分别授予。首次使用时单独授权，本机加密保存，视图关闭或正常重启后仍然有效。
- `files.write` 首次写入展示真实 diff；同一版本再次写入不再确认，但覆盖已有文件时，须由同一视图先完整读取该文件，且文件在此期间未被他人更新。
- `terminal.run` 首次授权时明确显示命令，并提醒后续可能执行不同命令；命令使用当前用户的登录 Shell，可联网并访问项目外文件。
- 可在「项目设置 → 插件权限」撤销单项或全部授权。项目撤权或插件版本变化后，旧授权不再有效。

在目录包的 `plugin.json` 顶层声明每个 target，例如：

```json
{
  "sdkMajor": 1,
  "permissions": [
    { "view": "main", "action": "host.call", "target": "files.list" }
  ]
}
```

```ts
import { connect } from '@best/plugin-sdk';

const client = await connect({ sdkMajor: 1 });
const result = await client.host.call({ action: 'files.list' });
```

- `browser.open` `{url}`：在隔离的临时页打开，禁止跨站重定向。
- `browser.read` `{}`：返回包含 `title`、`url`、`text` 的 JSON。
- `terminal.run` `{command}`：使用当前用户的登录 Shell，执行单行命令，限时 30 秒，可联网并访问项目外文件。
- `services.list` `{}`：列出项目服务。
- `services.logs` `{serviceId}`、`services.restart` `{serviceId}`：仅限已登记的服务。
- `files.list` `{path?}`：列出相对路径目录。
- `files.read` `{path}`：读取文本。
- `files.write` `{path, content}`：覆盖已有文件前须在同一视图完整读取，且文件未被更新；首次写入展示真实 diff，授权后不再确认。

返回 `{ action, text, truncated? }` 的调用其 `text` 为 JSON 列表，其余按语义解析；结果不完整时检查 `truncated`。
