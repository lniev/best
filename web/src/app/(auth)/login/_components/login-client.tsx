"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { LoginScreen } from "@best/workspace/login";

function getSearch() {
  return window.location.search;
}

export default function LoginClient() {
  return (
    <LoginScreen
      router={useRouter()}
      getSearch={getSearch}
      home={
        <Link
          href="/"
          className="mt-5 rounded px-3 py-2 text-sm text-muted-foreground hover:underline"
        >
          <span aria-hidden="true">← </span>返回首页
        </Link>
      }
    />
  );
}
