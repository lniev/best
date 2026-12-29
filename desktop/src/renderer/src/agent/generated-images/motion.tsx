import { useEffect, useRef } from "react";

const { sin, cos } = Math;

function texture() {
  const tile = document.createElement("canvas");
  tile.width = tile.height = 150;
  const grain = tile.getContext("2d");
  if (!grain) return tile;
  const pixels = grain.createImageData(tile.width, tile.height);
  for (let i = 0; i < pixels.data.length; i += 4) {
    const shade = Math.random() < 0.5 ? 0 : 255;
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = shade;
    pixels.data[i + 3] = Math.random() * 12;
  }
  grain.putImageData(pixels, 0, 0);
  return tile;
}

// The placeholder is independent of the image and the generation's progress.
// Draw in the same 520 × 325 coordinate space for every grid layout.
function paint(
  ctx: CanvasRenderingContext2D,
  noise: CanvasPattern | null,
  t: number,
  night: boolean,
) {
  const { width, height } = ctx.canvas;
  ctx.setTransform(width / 520, 0, 0, height / 325, 0, 0);
  ctx.fillStyle = night ? "#202633" : "#e8eaf3";
  ctx.fillRect(0, 0, 520, 325);
  function haze(x: number, y: number, r: number, color: string) {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, r);
    gradient.addColorStop(0, color);
    gradient.addColorStop(1, color.slice(0, 7) + "00");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 520, 325);
  }
  haze(
    85 + 115 * sin(t * 0.68),
    115 + 82 * sin(t * 0.92),
    320,
    night ? "#3771aaac" : "#a6c9f2db",
  );
  haze(
    404 + 90 * cos(t * 0.8),
    40 + 76 * cos(t * 0.89),
    293,
    night ? "#665093a6" : "#c2b4f1cd",
  );
  haze(
    258 + 181 * cos(t * 0.77),
    300 + 32 * sin(t * 0.67),
    250,
    night ? "#94587263" : "#ffdbc7bf",
  );
  haze(
    44 + 108 * sin(t * 0.98),
    287 + 56 * cos(t * 0.71),
    196,
    night ? "#3690978a" : "#c2f2f3db",
  );
  for (let i = 0; i < 2; i++) {
    const phase = t * (i ? -0.88 : 1.18) + i * 2.5;
    const y = (x: number) =>
      164 +
      38 * i +
      50 * sin(x * 0.009 + phase) +
      24 * sin(x * 0.012 - t * 0.91 + 1.4 * i) +
      23 * cos(x * 0.005 + t * 0.58);
    const path = new Path2D();
    path.moveTo(-20, y(-20));
    for (let x = -16; x <= 540; x += 4) path.lineTo(x, y(x));
    const ribbon = ctx.createLinearGradient(0, 0, 520, 0);
    ribbon.addColorStop(0, "#ffffff00");
    ribbon.addColorStop(
      0.5 + 0.26 * sin(phase),
      night ? "#dbeaff55" : "#ffffffac",
    );
    ribbon.addColorStop(1, "#ffffff08");
    ctx.save();
    const wash = new Path2D(path);
    wash.lineTo(540, 420);
    wash.lineTo(-20, 420);
    wash.closePath();
    ctx.clip(wash);
    ctx.lineWidth = 54;
    ctx.strokeStyle = ribbon;
    ctx.filter = "blur(" + (30 * width) / 520 + "px)";
    ctx.stroke(path);
    ctx.restore();
    ctx.lineWidth = 0.8;
    ctx.globalAlpha = 0.37;
    ctx.strokeStyle = ribbon;
    ctx.stroke(path);
    ctx.globalAlpha = 1;
  }
  haze(
    ((t * 0.32) % 1) * 860 - 170,
    143 + 52 * sin(t * 1.1),
    173,
    night ? "#cadcff29" : "#ffffff96",
  );
  ctx.resetTransform();
  if (noise) {
    ctx.fillStyle = noise;
    ctx.fillRect(0, 0, width, height);
  }
}

export function Motion({ index, single }: { index: number; single: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d", { alpha: false });
    if (!ctx || !canvas) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    const theme = canvas.closest("[data-light]");
    const dark = matchMedia("(prefers-color-scheme: dark)");
    let noise: CanvasPattern | null = null;
    let visible = false;
    let night = false;
    let frame = 0;
    let last = -Infinity;
    const tick = (now: number) => {
      if (now - last >= 1000 / 30) {
        paint(ctx, noise, now / 1000 + index * 1.9, night);
        last = now;
      }
      frame = requestAnimationFrame(tick);
    };
    const update = () => {
      cancelAnimationFrame(frame);
      if (!visible || document.hidden) return;
      const scale = Math.min(single ? 1.5 : 1.75, window.devicePixelRatio || 1);
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale));
      night = theme
        ? theme.getAttribute("data-light") === "false"
        : dark.matches;
      noise ??= ctx.createPattern(texture(), "repeat");
      last = -Infinity;
      if (still.matches) paint(ctx, noise, index * 1.9, night);
      else tick(performance.now());
    };
    const monitor = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    monitor.observe(canvas);
    const resize = new ResizeObserver(update);
    resize.observe(canvas);
    const colors = new MutationObserver(update);
    if (theme) colors.observe(theme, { attributeFilter: ["data-light"] });
    dark.addEventListener("change", update);
    still.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      visible = false;
      monitor.disconnect();
      colors.disconnect();
      resize.disconnect();
      dark.removeEventListener("change", update);
      still.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
      cancelAnimationFrame(frame);
    };
  }, [index, single]);
  return <canvas ref={ref} aria-hidden />;
}
