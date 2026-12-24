(() => {
  const root = document.getElementById('root')
  if (!root?.childElementCount || document.readyState === 'loading' ||
      typeof window.openvupDDUpdate?.snapshot !== 'function') return false
  const portal = document.getElementById('dd-modal-root')
  const dialogs = portal?.querySelectorAll('[role="dialog"], [role="alertdialog"]') ?? []
  // The update panel itself makes #root inert. Never ignore a second modal
  // (e.g. a feedback draft) or an inert background of unknown origin.
  return dialogs.length === 0 ? !root.inert :
    dialogs.length === 1 && dialogs[0].classList.contains('update-dialog')
})()
