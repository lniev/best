"use client";

import { createContext, useContext, type ComponentPropsWithRef, type RefObject } from "react";

type Scope = {
  light: boolean;
  density: "compact" | "standard" | "comfortable";
};

const ScopeContext = createContext<Scope | undefined>(undefined);
export const OverlayContainer = createContext<RefObject<HTMLElement | null> | undefined>(undefined);

function attributes(scope: Scope | undefined) {
  return scope && {
    "data-ev-scope": "",
    "data-light": scope.light,
    "data-density": scope.density,
  };
}

/** Make a local theme and density travel with portals outside the DOM subtree. */
export function OverlayScope({ light, density, ...props }: ComponentPropsWithRef<"div"> & Scope) {
  const scope = { light, density };
  return (
    <ScopeContext.Provider value={scope}>
      <div {...props} {...attributes(scope)} />
    </ScopeContext.Provider>
  );
}

export function useOverlayPortal() {
  return {
    container: useContext(OverlayContainer),
    ...attributes(useContext(ScopeContext)),
  };
}
