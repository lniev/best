"use client";

import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { EveronLogo } from "./brand";
import { loginSchema } from "@best/contracts";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { FeedbackState } from "./_components/feedback";
import { useSession } from "./session";
import { returnPath, type WorkspaceRouter } from "./routes";

type LoginProps = {
  router: WorkspaceRouter;
  getSearch: () => string;
  home?: ReactNode;
  fallback?: "/" | "/chat";
};

export function LoginScreen({ home, ...props }: LoginProps) {
  return (
    <main className="flex flex-1 flex-col items-center justify-center bg-sidebar px-5 py-10 font-sans">
      <section className="w-full max-w-[420px] rounded-dialog border border-border bg-elevated px-6 py-8 sm:p-10">
        <div className="flex items-center gap-3">
          <EveronLogo className="w-32 max-w-[55%] text-brand-ink" />
          <span className="border-l border-border pl-3 text-sm text-muted-foreground">
            用户端
          </span>
        </div>
        <h1 className="mt-8 mb-6 text-3xl font-semibold tracking-tight">
          登录账号
        </h1>
        <LoginForm {...props} />
      </section>
      {home}
    </main>
  );
}

export function LoginForm({
  router,
  getSearch,
  fallback = "/",
  local,
  onBusyChange,
}: LoginProps & { local?: boolean; onBusyChange?(busy: boolean): void }) {
  const { auth, session } = useSession();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState("");
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (session.status === "authenticated")
      router.replace(returnPath(getSearch(), fallback));
  }, [router, getSearch, fallback, session.status]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth || pending.current) return;
    const form = event.currentTarget;
    const data = loginSchema.safeParse(Object.fromEntries(new FormData(form)));
    if (!data.success) {
      const name =
        data.error.issues[0].path[0] === "username" ? "username" : "password";
      setInvalid(name);
      setError(name === "username" ? "请输入用户名" : "请输入密码");
      form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.focus();
      return;
    }

    pending.current = true;
    setBusy(true);
    onBusyChange?.(true);
    setError("");
    setInvalid("");
    try {
      await auth.login(data.data);
      form.reset();
      setVisible(false);
      // The desktop dialog unmounts as soon as authentication succeeds.
      if (local && getSearch()) router.replace(returnPath(getSearch(), fallback));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "登录失败，请重试");
    } finally {
      pending.current = false;
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  if (session.status === "loading" || session.status === "authenticated") {
    return (
      <FeedbackState compact tone="loading" title={session.user ? "已登录，正在跳转…" : "正在恢复登录状态…"} />
    );
  }

  return (
    <form
      method="post"
      data-density="comfortable"
      noValidate
      onSubmit={submit}
      onInput={() => {
        setError("");
        setInvalid("");
      }}
      aria-busy={busy}
      className="space-y-5 text-sm font-medium"
    >
      {!local && session.status === "error" && (
        <FeedbackState compact tone="error" title="暂时无法恢复登录状态" description="可以重试或重新登录。"
          actions={<Button type="button" variant="outline" disabled={busy} onClick={() => auth?.restore()}>重试</Button>} />
      )}
      <div>
        <label htmlFor="username">用户名</label>
        <Input
          className="mt-2 px-4 text-base"
          id="username"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="请输入用户名"
          required
          readOnly={busy}
          aria-invalid={invalid === "username"}
          aria-describedby={invalid === "username" ? "login-error" : undefined}
        />
      </div>
      <div>
        <label htmlFor="password">密码</label>
        <div className="relative mt-2">
          <Input
            className="pr-16 pl-4 text-base"
            id="password"
            name="password"
            type={visible ? "text" : "password"}
            autoComplete="current-password"
            placeholder="请输入密码"
            required
            readOnly={busy}
            aria-invalid={invalid === "password"}
            aria-describedby={
              invalid === "password" ? "login-error" : undefined
            }
          />
          <Button
            variant="ghost"
            type="button"
            className="absolute inset-y-0 right-0 my-auto px-4 text-muted-foreground hover:underline"
            onClick={() => setVisible(!visible)}
            aria-label={visible ? "隐藏密码" : "显示密码"}
          >
            {visible ? "隐藏" : "显示"}
          </Button>
        </div>
      </div>
      {error && (
        <FeedbackState compact tone="error" id="login-error" title={error} />
      )}
      <Button type="submit" loading={busy} className="mt-2 w-full text-base">
        {busy ? "正在登录…" : "登录"}
      </Button>
    </form>
  );
}
