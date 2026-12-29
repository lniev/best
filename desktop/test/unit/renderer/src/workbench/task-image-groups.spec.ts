import { expect, it } from "vitest";
import { taskImageGroups } from "../../../../../src/renderer/src/workbench/task-image-groups";

it("groups only sibling PNG and SVG exports, puts PNG first, and keeps other output images visible", () => {
  const paths = [
    "public/logo.svg",
    "icon/logo.png",
    "public/logo.png",
    "public/logo.png",
    "public/logo.webp",
    "public/mark.SVG",
    "public/mark.PNG",
  ];
  expect(
    taskImageGroups(paths.map((path) => ({ path, bytes: 42 }))).map((group) =>
      group.map((image) => image.path),
    ),
  ).toEqual([
    ["public/logo.png", "public/logo.svg"],
    ["icon/logo.png"],
    ["public/logo.webp"],
    ["public/mark.PNG", "public/mark.SVG"],
  ]);
});
