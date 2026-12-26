;(() => {
  const { protocol, hostname, port } = window.location
  const local =
    !port &&
    ((protocol === 'tauri:' && hostname === 'localhost') ||
      (['http:', 'https:'].includes(protocol) && hostname === 'tauri.localhost'))
  if (window !== window.top || !local) return
  const platform = '__PLATFORM__'
  Object.defineProperty(window, '__ARKADE_NATIVE__', {
    value: Object.freeze({ version: 1, platform }),
    writable: false,
    configurable: false,
  })
  // iOS reports no new windows to the host. As a navigation, the address reaches the system browser.
  if (platform === 'ios') {
    window.open = (url) => {
      if (url) window.location.assign(url)
      return null
    }
  }
})()
