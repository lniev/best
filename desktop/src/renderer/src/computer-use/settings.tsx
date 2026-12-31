import { Check, Cloud, RefreshCw } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import {
  ManagementBadge,
  ManagementHeader,
  ManagementNotice,
  ManagementPage,
  ManagementRow,
  ManagementSwitch,
} from "@best/workspace/management";
import { PanelFacts } from "@best/workspace/tool-panel";
import type { ComputerUseState } from "@best/desktop-sdk";
import { useExtensionSlots } from "@best/workspace/session";
import { useComputerUse } from "./context";
import css from "./settings.module.css";

const phases: Record<ComputerUseState["phase"], string> = {
  idle: "空闲",
  starting: "启动中",
  ready: "就绪",
  running: "执行中",
  waiting: "等待确认",
  stopped: "已停止",
  error: "异常",
};
const cloudPhases: Record<
  NonNullable<ComputerUseState["cloud"]>["phase"],
  string
> = {
  off: "未开启",
  connecting: "连接中",
  online: "已连接",
  error: "连接失败",
};
type Perm = "accessibility" | "screenRecording";

export function ComputerSettings() {
  const { state, supported, pending, issue, run } = useComputerUse();
  const requestLogin = useExtensionSlots()?.requestLogin;
  if (requestLogin) {
    return (
      <ManagementPage aria-label="电脑操作">
        <ManagementHeader
          title="电脑操作"
          description="登录 Everon 后可配置电脑操作和应用授权。"
          actions={<Button type="button" onClick={requestLogin}>登录 Everon</Button>}
        />
      </ManagementPage>
    );
  }
  const refresh = () => run({ op: "refresh" });
  const retry = (
    <Button type="button" variant="outline" disabled={!supported || pending} onClick={refresh}>
      <RefreshCw aria-hidden />重试
    </Button>
  );
  const header = (
    <ManagementHeader
      title="电脑操作"
      actions={
        <IconButton
          type="button"
          aria-label="刷新电脑操作状态"
          title="刷新电脑操作状态"
          disabled={!supported || pending}
          onClick={refresh}
        >
          <RefreshCw aria-hidden />
        </IconButton>
      }
    />
  );

  if (!state) {
    return (
      <ManagementPage aria-label="电脑操作">
        {header}
        {issue || !supported ? (
          <ManagementNotice tone="danger" actions={supported && retry}>
            {issue ?? "当前环境不支持电脑操作。"}
          </ManagementNotice>
        ) : (
          <ManagementNotice tone="progress">正在读取电脑操作状态…</ManagementNotice>
        )}
      </ManagementPage>
    );
  }

  const {
    enabled,
    installed,
    accessibility,
    screenRecording,
    locked,
    version,
    phase,
    taskId,
  } = state;
  const permissions = accessibility && screenRecording;
  const ready = installed && permissions && !locked && phase !== "error";
  const cloud = state.cloud;
  const cloudPhase = cloud?.phase ?? "off";
  const cloudOn = cloudPhase !== "off";
  const cloudReady = ready && enabled;
  const cloudLocked = !supported || pending;
  const cloudToggleDisabled = cloudOn ? cloudLocked : !cloudReady || cloudLocked;
  const cloudReconnect = () => run({ op: "cloud", enabled: true });
  const status = !installed
    ? "未安装"
    : locked
      ? "屏幕已锁定"
      : !permissions
        ? "缺少权限"
        : phase === "error"
          ? "异常"
          : enabled
            ? "已启用"
            : "可用";

  function permissionRow(key: Perm, granted: boolean) {
    const title = key === "accessibility" ? "辅助功能" : "屏幕录制";
    return (
      <ManagementRow
        title={title}
        actions={granted ? (
          <ManagementBadge tone="success"><Check aria-hidden />已允许</ManagementBadge>
        ) : (
          <Button
            type="button"
            variant="outline"
            aria-label={`前往设置·${title}`}
            disabled={!supported || pending}
            onClick={() => run({ op: "settings", permission: key })}
          >
            前往设置
          </Button>
        )}
      />
    );
  }

  return (
    <ManagementPage aria-label="电脑操作">
      {header}
      {issue && <ManagementNotice tone="danger">{issue}</ManagementNotice>}
      {state.error && (
        <ManagementNotice tone="danger" actions={retry}>{state.error}</ManagementNotice>
      )}
      {locked && <ManagementNotice tone="warning">屏幕已锁定，请先解锁后再继续。</ManagementNotice>}
      {!installed && (
        <ManagementNotice>电脑操作由 Everon 内置执行器提供，不可用时请刷新重试。</ManagementNotice>
      )}

      <ManagementRow
        title="允许本机 Agent 操作电脑"
        description={
          <>
            本机当前账号的所有项目和会话共用此设置。
            {ready
              ? "本机任务可申请操作应用，只读任务除外。应用内容可能发送给当前模型。截图随对话保留，仅加密保存在本机。清除最近记录不会删除聊天中的截图。"
              : "启用前需解锁电脑并授予系统权限。"}
          </>
        }
        actions={
          <ManagementSwitch
            label="启用电脑操作"
            checked={enabled}
            disabled={!enabled && (!ready || pending || !supported)}
            onCheckedChange={next => run({ op: "enable", enabled: next })}
          />
        }
      />
      <div className={css.meta}>
        <PanelFacts>
          <dt>可用状态</dt>
          <dd><ManagementBadge tone={ready ? "success" : "warning"}>{status}</ManagementBadge></dd>
          <dt>当前状态</dt><dd>{phases[phase]}</dd>
          <dt>当前操作 Agent</dt><dd>{state.agentName || "无"}</dd>
          <dt>执行器版本</dt><dd>{version || "未知"}</dd>
        </PanelFacts>
      </div>
      <section className={css.group}>
        <h2>Everon Cloud</h2>
        <ManagementRow
          title="允许 Everon Cloud 使用这台 Mac"
          description="开启后登录同账号自动连接，关闭则停止。云端聊天可选用此设备。获准应用的内容可能发给模型，工具返回的截图随云端消息保存。"
          actions={
            <ManagementSwitch
              label="允许 Everon Cloud 使用这台 Mac"
              checked={cloudOn}
              disabled={cloudToggleDisabled}
              onCheckedChange={next => run({ op: "cloud", enabled: next })}
            />
          }
        />
        <div className={css.meta}>
          <PanelFacts>
            <dt>连接状态</dt>
            <dd>
              <ManagementBadge tone={cloudPhase === "online" ? "success" : cloudPhase === "error" ? "danger" : "neutral"}>
                {cloudPhases[cloudPhase]}
              </ManagementBadge>
            </dd>
            {cloud?.name && <><dt>设备名称</dt><dd>{cloud.name}</dd></>}
          </PanelFacts>
        </div>
        {cloudPhase === "error" && cloud?.error && (
          <ManagementNotice
            tone="danger"
            actions={
              <Button type="button" variant="outline" disabled={cloudLocked} onClick={cloudReconnect}>
                <Cloud aria-hidden />重连
              </Button>
            }
          >
            {cloud.error}
          </ManagementNotice>
        )}
        {!cloudReady && !cloudOn && <p>需先启用本机电脑操作，再进行连接。</p>}
      </section>

      <section className={css.group}>
        <h2>系统权限</h2>
        {permissionRow("accessibility", accessibility)}
        {permissionRow("screenRecording", screenRecording)}
      </section>

      <section className={css.group}>
        <h2>允许的应用</h2>
        {state.allowedApps.length ? (
          <ul className={css.apps}>
            {state.allowedApps.map((app, i) => (
              <li key={`${app}-${i}`}><ManagementBadge>{app}</ManagementBadge></li>
            ))}
          </ul>
        ) : <p>当前任务暂无应用授权。</p>}
      </section>

      <section className={css.group}>
        <h2>已记住的授权</h2>
        {state.remembered?.length ? state.remembered.map(grant => (
          <ManagementRow
            key={grant.id}
            title={grant.name}
            description={
              <>
                {grant.source === "cloud" ? "Everon Cloud" : "本机 Agent"}
                {grant.kind === "input" ? " · 输入控制" : ""}
              </>
            }
            actions={
              <Button type="button" variant="outline" aria-label={`撤销 ${grant.name} 的授权`}
                disabled={!supported || pending} onClick={() => run({ op: "forget", id: grant.id })}>
                撤销
              </Button>
            }
          />
        )) : <p>暂无已记住的授权。</p>}
      </section>

      <section className={css.group}>
        <h2>任务授权</h2>
        {enabled && taskId ? (
          <ManagementRow
            title="当前任务运行中"
            description="停止本轮任务并收回控制权。"
            actions={
              <Button type="button" variant="destructive" onClick={() => run({ op: "stop", taskId })}>
                停止并接管
              </Button>
            }
          />
        ) : <p>当前无运行中的任务。</p>}
      </section>
    </ManagementPage>
  );
}
