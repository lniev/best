import { createContext } from "react";

export const copyBrowserText = (text: string) => navigator.clipboard.writeText(text);

// The desktop host provides a write-only bridge. Web keeps its browser policy.
export const CopyTextContext = createContext(copyBrowserText);
