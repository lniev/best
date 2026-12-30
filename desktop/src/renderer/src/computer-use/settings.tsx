import { Check, Cloud, RefreshCw } from "lucide-react";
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
      <section className={css.page} aria-label="电脑操作">
        <div className={css.content}>
          <header className={css.heading}><h1>电脑操作</h1></header>
          <div className={css.group}>
            <p className={css.note}>登录 Best 后可配置电脑操作和应用授权。</p>
            <button type="button" onClick={requestLogin}>登录 Best</button>
          </div>
        </div>
      </section>
    );
  }
  const refresh = () => run({ op: "refresh" });

  const retry = (
    <button type="button" disabled={!supported || pending} onClick={refresh}>
      <RefreshCw size={14} aria-hidden="true" />
      重试
    </button>
  );

  const header = (
    <header className={css.heading}>
      <h1>电脑操作</h1>
      <button
        type="button"
        className={css.iconBtn}
        aria-label="刷新电脑操作状态"
        disabled={!supported || pending}
        onClick={refresh}
      >
        <RefreshCw size={16} aria-hidden="true" />
      </button>
    </header>
  );

  if (!state) {
    return (
      <section className={css.page} aria-label="电脑操作">
        <div className={css.content}>
          {header}
          {issue || !supported ? (
            <div className={css.failure}>
              <p>{issue ?? "当前环境不支持电脑操作。"}</p>
              {supported ? retry : null}
            </div>
          ) : (
            <p className={css.note}>正在读取电脑操作状态…</p>
          )}
        </div>
      </section>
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

  const perm = (key: Perm, ok: boolean) => (
    <div className={css.row} key={key}>
      <span>{key === "accessibility" ? "辅助功能" : "屏幕录制"}</span>
      {ok ? (
        <span className={css.ok}>
          <Check size={14} aria-hidden="true" />
          已允许
        </span>
      ) : (
        <button
          type="button"
          disabled={!supported || pending}
          onClick={() => run({ op: "settings", permission: key })}
        >
          前往设置
        </button>
      )}
    </div>
  );

  return (
    <section className={css.page} aria-label="电脑操作">
      <div className={css.content}>
        {header}
        {issue ? <p className={css.error}>{issue}</p> : null}
        {state.error ? (
          <div className={css.errorRow}>
            <p className={css.error}>{state.error}</p>
            {retry}
          </div>
        ) : null}
        {locked ? (
          <p className={css.note}>屏幕已锁定，请先解锁后再继续。</p>
        ) : null}
        {!installed ? (
          <p className={css.note}>
            电脑操作由 Best 内置执行器提供，不可用时请刷新重试。
          </p>
        ) : null}

        <div className={css.group}>
          <div className={css.row}>
            <div className={css.item}>
              <span>允许本机 Agent 操作电脑</span>
              <span className={css.note}>
                本机当前账号的所有项目和会话共用此设置。
                {ready
                  ? "本机任务可申请操作应用（只读任务除外）。应用内容可能发送给当前模型；截图随对话保留，仅加密保存在本机；清除最近记录不会删除聊天中的截图。"
                  : "启用前需解锁电脑并授予系统权限。"}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label="启用电脑操作"
              disabled={!enabled && (!ready || pending || !supported)}
              className={css.switch}
              data-on={enabled}
              onClick={() => run({ op: "enable", enabled: !enabled })}
            >
              <span className={css.knob} />
            </button>
          </div>
          <dl className={css.meta}>
            <div>
              <dt>可用状态</dt>
              <dd data-ready={ready}>{status}</dd>
            </div>
            <div>
              <dt>当前状态</dt>
              <dd>{phases[phase]}</dd>
            </div>
            <div>
              <dt>当前操作 Agent</dt>
              <dd>{state.agentName || "无"}</dd>
            </div>
            <div>
              <dt>执行器版本</dt>
              <dd>{version || "未知"}</dd>
            </div>
          </dl>
        </div>

        <div className={css.group}>
          <h2>Best Cloud</h2>
          <div className={css.row}>
            <div className={css.item}>
              <span>允许 Best Cloud 使用这台 Mac</span>
              <span className={css.note}>
                开启后登录同账号自动连接，关闭则停止。云端聊天可选用此设备；获准应用的内容可能发给模型，工具返回的截图随云端消息保存。
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={cloudOn}
              aria-label="允许 Best Cloud 使用这台 Mac"
              disabled={cloudToggleDisabled}
              className={css.switch}
              data-on={cloudOn}
              onClick={() => run({ op: "cloud", enabled: !cloudOn })}
            >
              <span className={css.knob} />
            </button>
          </div>
          <dl className={css.meta}>
            <div>
              <dt>连接状态</dt>
              <dd data-ready={cloudPhase === "online"}>
                {cloudPhases[cloudPhase]}
              </dd>
            </div>
            {cloud?.name ? (
              <div>
                <dt>设备名称</dt>
                <dd>{cloud.name}</dd>
              </div>
            ) : null}
          </dl>
          {cloudPhase === "error" && cloud?.error ? (
            <div className={css.errorRow}>
              <p className={css.error}>{cloud.error}</p>
              <button type="button" disabled={cloudLocked} onClick={cloudReconnect}>
                <Cloud size={14} aria-hidden="true" />
                重连
              </button>
            </div>
          ) : null}
          {!cloudReady && !cloudOn ? (
            <p className={css.note}>
              需先启用本机电脑操作，再进行连接。
            </p>
          ) : null}
        </div>

        <div className={css.group}>
          <h2>系统权限</h2>
          {perm("accessibility", accessibility)}
          {perm("screenRecording", screenRecording)}
        </div>

        <div className={css.group}>
          <h2>允许的应用</h2>
          {state.allowedApps.length ? (
            <ul className={css.apps}>
              {state.allowedApps.map((app, i) => (
                <li key={`${app}-${i}`}>{app}</li>
              ))}
            </ul>
          ) : (
            <p className={css.note}>当前任务暂无应用授权。</p>
          )}
        </div>

        <div className={css.group}>
          <h2>已记住的授权</h2>
          {state.remembered?.length ? (
            <ul className={css.apps}>
              {state.remembered.map((grant) => (
                <li key={grant.id} className={css.grant}>
                  <span className={css.grantName}>
                    <span className={css.grantTitle} title={grant.name}>
                      {grant.name}
                    </span>
                    <span className={css.plain}>
                      {grant.source === "cloud" ? "Best Cloud" : "本机 Agent"}
                      {grant.kind === "input" ? " · 输入控制" : ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={!supported || pending}
                    onClick={() => run({ op: "forget", id: grant.id })}
                  >
                    撤销
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className={css.note}>暂无已记住的授权。</p>
          )}
        </div>

        <div className={css.group}>
          <h2>任务授权</h2>
          {enabled && taskId ? (
            <>
              <div className={css.row}>
                <div className={css.item}>
                  <span>当前任务运行中</span>
                  <span className={css.note}>停止本轮任务并收回控制权。</span>
                </div>
                <button type="button" onClick={() => run({ op: "stop", taskId })}>
                  停止并接管
                </button>
              </div>
            </>
          ) : (
            <p className={css.note}>当前无运行中的任务。</p>
          )}
        </div>
      </div>
    </section>
  );
}
