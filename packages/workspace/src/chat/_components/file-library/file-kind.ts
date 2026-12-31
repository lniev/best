import {
  FileCode2, FileImage, FileSpreadsheet, FileText, PanelsTopLeft, type LucideIcon,
} from "lucide-react";
import { sourceKind } from "../../../_components/tools/source-kind";

export function fileExtension(name: string): string {
  const ext = /[^./\\]\.([a-z0-9]{1,12})$/i.exec(name)?.[1];
  return ext?.toUpperCase() ?? "";
}

// Icons describe the name. Access, preview and execution still depend on
// the validated attachment or project response, never the suffix alone.
export function fileIcon(name: string, kind?: "image" | "text"): LucideIcon {
  if (kind === "image") return FileImage;
  const ext = fileExtension(name);
  if (!kind && /^(?:PNG|JPE?G|SVG|GIF|WEBP|AVIF|HEIC)$/.test(ext)) return FileImage;
  if (/^(?:CSV|TSV|XLSX?|ODS)$/.test(ext)) return FileSpreadsheet;
  if (ext === "HTML" || ext === "HTM") return PanelsTopLeft;
  return sourceKind(name) ? FileCode2 : FileText;
}

// Orca 1.4.214 · shared/text/format-bytes.ts · MIT · desktop/third-party/orca-LICENSE.txt
/** One-decimal size, e.g. "512 B", "1.5 KB", "12.3 MB", "1.5 GB". */
export function formatBytesOneDecimal(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  // Why: pick the unit from the printed KB so 1048575 bytes reads "1.0 MB", not "1024.0 KB".
  const kilobytes = Math.round((bytes / 1024) * 10) / 10;
  return kilobytes < 1024
    ? `${kilobytes.toFixed(1)} KB`
    : formatMegabytesOrLarger(bytes);
}

function formatMegabytesOrLarger(bytes: number): string {
  const megabytes = (bytes / 1024 ** 2).toFixed(1);
  if (Number(megabytes) < 1024) return megabytes + " MB";
  const gigabytes = (bytes / 1024 ** 3).toFixed(1);
  return Number(gigabytes) < 1024
    ? gigabytes + " GB"
    : (bytes / 1024 ** 4).toFixed(1) + " TB";
}
