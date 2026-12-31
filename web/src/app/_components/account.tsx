"use client";

import { Button } from "@best/ui/button";
import { FeedbackState } from "@best/workspace/feedback";
import Image from "next/image";
import Link from "next/link";
import appIcon from "../icon.svg";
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
    <header className="flex w-full flex-wrap items-center justify-between gap-3 pt-8 text-sm sm:pt-12">
      <span className="flex items-center gap-2">
        <Image src={appIcon} alt="" width={32} height={32} unoptimized />
        <strong className="text-lg tracking-tight">Everon</strong>
      </span>
      {session.status === "loading" && (
        <FeedbackState compact tone="loading" title="正在恢复登录状态…" />
      )}
      {session.status === "error" && (
        <FeedbackState compact tone="error" title="暂时无法恢复登录状态"
          actions={<Button variant="outline" type="button" onClick={() => auth?.restore()}>重试</Button>} />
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
            <Button type="button" variant="outline" loading={busy} onClick={logout}>
              {busy ? "正在退出…" : "退出登录"}
            </Button>
          </div>
          {failure?.session === session && (
            <FeedbackState compact tone="error" title={failure.message} />
          )}
        </>
      )}
    </header>
  );
}
