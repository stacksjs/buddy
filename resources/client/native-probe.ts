interface NativeSidebarOptions {
  spaces?: unknown[]
  activeSpace?: string
}

type ProbeWindow = Window & {
  craft?: { nativeUI?: { createSpacesSidebar?: (options: NativeSidebarOptions) => unknown } }
  __craftNativeSidebar?: boolean
}

// This script runs during document parsing, before the sidebar can mount.
(() => {
  const probeWindow = window as ProbeWindow
  let spacesBound = 0
  let sidebarOptions: NativeSidebarOptions | undefined

  function report(payload: Record<string, unknown>) {
    navigator.sendBeacon('/native-probe', new Blob([JSON.stringify(payload)], { type: 'application/json' }))
  }

  try {
    const nativeUI = probeWindow.craft?.nativeUI
    if (nativeUI && typeof nativeUI.createSpacesSidebar === 'function') {
      const createSidebar = nativeUI.createSpacesSidebar.bind(nativeUI)
      nativeUI.createSpacesSidebar = (options) => {
        spacesBound++
        sidebarOptions = options
        return createSidebar(options)
      }
    }
  }
  catch {}

  try {
    const craft = probeWindow.craft
    report({
      seen: true,
      craft: Boolean(craft),
      gestures: typeof craft?.gestures?.onSwipe === 'function',
      nativeUI: Boolean(craft?.nativeUI),
      spacesSidebar: typeof craft?.nativeUI?.createSpacesSidebar === 'function',
      nativeSidebarFlag: Boolean(probeWindow.__craftNativeSidebar),
      userAgent: navigator.userAgent.slice(0, 60),
    })
  }
  catch {}

  setTimeout(() => {
    const craft = probeWindow.craft
    report({
      seen: true,
      phase: 'mounted',
      craft: Boolean(craft),
      gestures: typeof craft?.gestures?.onSwipe === 'function',
      spacesSidebar: typeof craft?.nativeUI?.createSpacesSidebar === 'function',
      spacesBound,
      spacesCount: sidebarOptions?.spaces?.length ?? 0,
      activeSpace: sidebarOptions?.activeSpace ?? null,
    })
  }, 2500)
})()
