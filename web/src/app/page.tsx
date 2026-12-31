import { EveronLogo } from "@best/workspace/brand";
import Link from "next/link";
import Account from "./_components/account";

export default function Home() {
  return (
    <div className="flex min-h-dvh flex-col bg-brand-surface px-6 text-brand-title sm:px-[6vw]">
      <Account />
      <main className="flex flex-1 items-center justify-center py-16">
        <h1 className="w-full max-w-[800px]">
          <EveronLogo className="block w-full sm:hidden" />
          <EveronLogo tagline className="hidden w-full sm:block" />
        </h1>
      </main>
      <footer className="flex flex-wrap items-center justify-between gap-5 pb-9 sm:pb-14">
        <p className="text-sm tracking-wider opacity-70">地平线之后 · 不追逐终点，只拓展边界</p>
        <Link
          href="/chat"
          className="inline-flex items-center gap-4 rounded-full bg-brand-title px-6 py-3 text-sm font-medium text-brand-surface transition-opacity hover:opacity-85"
        >
          进入聊天 <span aria-hidden>→</span>
        </Link>
      </footer>
    </div>
  );
}
