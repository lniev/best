"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useSession } from "../query-provider";

export default function Account() {
  const { auth, session } = useSession();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{
    session: typeof session;
    message: string;
  }>();

  async function logout() {
    if (!auth || pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await auth.logout();
    } catch (cause) {
      setFailure({
        session,
        message: cause instanceof Error ? cause.message : "退出失败，请重试",
      });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <header className="flex w-full flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-5 text-sm dark:border-zinc-800">
      <span className="flex items-center gap-2">
        <strong className="text-xl tracking-tight">Best</strong> 用户端
      </span>
      {session.status === "loading" && (
        <span role="status">正在恢复登录状态…</span>
      )}
      {session.status === "error" && (
        <span role="alert">
          暂时无法恢复登录状态，
          <button
            className="cursor-pointer underline"
            onClick={() => auth?.restore()}
          >
            重试
          </button>
        </span>
      )}
      {(session.status === "anonymous" || session.status === "error") && (
        <Link
          className="rounded-full bg-foreground px-5 py-2.5 font-medium text-background hover:opacity-80"
          href="/login"
        >
          登录
        </Link>
      )}
      {session.user && (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-4">
            <span className="truncate" title={session.user.username}>
              当前账号{" "}
              <bdi className="font-medium">{session.user.username}</bdi>
            </span>
            <Link
              href="/chat"
              className="shrink-0 rounded-full bg-foreground px-4 py-2 font-medium text-background hover:opacity-80"
            >
              进入聊天
            </Link>
            <button
              className="shrink-0 cursor-pointer rounded-full border border-zinc-300 px-4 py-2 hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:hover:bg-zinc-900"
              onClick={logout}
              disabled={busy}
            >
              {busy ? "正在退出…" : "退出登录"}
            </button>
          </div>
          {failure?.session === session && (
            <p
              role="alert"
              className="w-full text-right text-red-600 dark:text-red-400"
            >
              {failure.message}
            </p>
          )}
        </>
      )}
    </header>
  );
}
