import { create } from 'zustand'

interface LayoutState {
  collapsed: boolean
  toggleSidebar: () => void
}

export const useLayoutStore = create<LayoutState>((set) => ({
  collapsed: false,
  toggleSidebar: () => set((state) => ({ collapsed: !state.collapsed })),
}))
