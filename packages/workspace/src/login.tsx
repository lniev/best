"use client";

import { loginSchema } from "@best/contracts";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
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
    <main className="flex flex-1 flex-col items-center justify-center bg-zinc-50 px-5 py-10 font-sans dark:bg-black">
      <section className="w-full max-w-[420px] rounded-3xl border border-zinc-200 bg-white px-6 py-8 shadow-sm sm:p-10 dark:border-zinc-800 dark:bg-zinc-950">
        <div className="flex items-center gap-3">
          <span className="text-2xl font-bold tracking-tight">Best</span>
          <span className="border-l border-zinc-300 pl-3 text-sm text-zinc-600 dark:border-zinc-700 dark:text-zinc-400">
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

const inputClass =
  "h-12 w-full rounded-xl border border-zinc-300 bg-transparent px-4 text-base outline-offset-2 placeholder:text-zinc-500 focus:outline-2 aria-invalid:border-red-500 dark:border-zinc-700";

export function LoginForm({
  router,
  getSearch,
  fallback = "/",
  local,
}: LoginProps & { local?: boolean }) {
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
    }
  }

  if (session.status === "loading" || session.status === "authenticated") {
    return (
      <p role="status" className="text-sm text-zinc-600 dark:text-zinc-400">
        {session.user ? "已登录，正在跳转…" : "正在恢复登录状态…"}
      </p>
    );
  }

  return (
    <form
      method="post"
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
        <p role="alert">
          暂时无法恢复登录状态，
          <button
            type="button"
            disabled={busy}
            className="cursor-pointer underline"
            onClick={() => auth?.restore()}
          >
            重试
          </button>
          或重新登录。
        </p>
      )}
      <div>
        <label htmlFor="username">用户名</label>
        <input
          className={`${inputClass} mt-2`}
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
          <input
            className={`${inputClass} pr-16`}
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
          <button
            type="button"
            className="absolute inset-y-0 right-0 cursor-pointer rounded-xl px-4 text-zinc-600 hover:underline dark:text-zinc-400"
            onClick={() => setVisible(!visible)}
            aria-label={visible ? "隐藏密码" : "显示密码"}
          >
            {visible ? "隐藏" : "显示"}
          </button>
        </div>
      </div>
      {error && (
        <p
          role="alert"
          id="login-error"
          className="text-red-600 dark:text-red-400"
        >
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={busy}
        className="mt-2 h-12 w-full cursor-pointer rounded-full bg-foreground text-base font-medium text-background hover:opacity-85 disabled:cursor-wait disabled:opacity-60"
      >
        {busy ? "正在登录…" : "登录"}
      </button>
    </form>
  );
}
