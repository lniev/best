import type { TaskImage } from "@best/desktop-sdk";

export function imageFormat(path: string) {
  return path.slice(path.lastIndexOf(".") + 1).toLowerCase();
}

// Match a vector and its raster export only in the same directory. A file
// with the same basename in another folder belongs to a separate result.
export function taskImageGroups(images: readonly TaskImage[]) {
  const groups = new Map<string, TaskImage[]>();
  for (const image of images) {
    const format = imageFormat(image.path);
    const key =
      format === "svg" || format === "png"
        ? "pair:" + image.path.slice(0, image.path.lastIndexOf("."))
        : "file:" + image.path;
    const group = groups.get(key) ?? [];
    if (group.some((item) => item.path === image.path)) continue;
    if (format === "png") group.unshift(image);
    else group.push(image);
    groups.set(key, group);
  }
  return [...groups.values()];
}
