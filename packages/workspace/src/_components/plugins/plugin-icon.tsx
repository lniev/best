import type { PluginInstallation } from "@best/contracts";
import {
  BookOpen,
  CalendarDays,
  Globe,
  LayoutGrid,
  Puzzle,
} from "lucide-react";

const icons = {
  calendar: CalendarDays,
  globe: Globe,
  grid: LayoutGrid,
  book: BookOpen,
};

export function PluginIcon({ icon }: { icon: PluginInstallation["icon"] }) {
  const Icon = icon ? icons[icon] : Puzzle;
  return <Icon aria-hidden />;
}
