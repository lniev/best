import { expect, it } from "vitest";
import { browserAddress } from "../../../../../src/renderer/src/workbench/sidebar-browser";

it("opens local development addresses over HTTP and ordinary domains over HTTPS", () => {
  expect(browserAddress("localhost:3000")).toBe("http://localhost:3000/");
  expect(browserAddress("127.0.0.1:5173/a")).toBe("http://127.0.0.1:5173/a");
  expect(browserAddress("[::1]:8080")).toBe("http://[::1]:8080/");
  expect(browserAddress(" example.test:444/a?b=1#c ")).toBe(
    "https://example.test:444/a?b=1#c",
  );
  expect(browserAddress("https://localhost:3000")).toBe("https://localhost:3000/");
});

it("does not turn invalid input, credentials or non-web schemes into navigation", () => {
  for (const value of [
    "search phrase",
    "file:///tmp/a.txt",
    "javascript:alert(1)",
    "mailto:test@example.test",
    "ftp://example.test",
    "https://user:pass@example.test",
    "https://example.test/" + "字".repeat(1000),
  ])
    expect(browserAddress(value)).toBeUndefined();
});
