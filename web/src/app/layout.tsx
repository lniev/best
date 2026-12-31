import type { Metadata } from "next";
import QueryProvider from "./query-provider";
import "./globals.css";

export const metadata: Metadata = {
  title: "Everon 用户端",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="zh-CN" className="h-full antialiased">
      <body className="min-h-full flex flex-col">
        <QueryProvider>{children}</QueryProvider>
      </body>
    </html>
  );
}
