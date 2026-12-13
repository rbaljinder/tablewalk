// Reuse the same live explorer and worker. The modal also fills the viewport
// on devices and embedded pages where native fullscreen isn't available.
export function enableFullscreen(demo: HTMLElement, resize: () => void) {
  const dock = demo.querySelector<HTMLElement>('.dock')!;
  const explorer = dock.querySelector<HTMLElement>('.explorer')!;
  const dialog = dock.querySelector('dialog')!;
  const toggle = explorer.querySelector<HTMLButtonElement>('[data-expand]')!;
  function update() {
    const label = dialog.open ? 'Exit full screen' : 'Full screen';
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.querySelector('span')!.textContent = dialog.open ? 'Exit' : label;
    resize();
    toggle.focus({ preventScroll: true });
  }
  function close() {
    if (!dialog.open) return;
    dialog.close();
    dock.append(explorer);
    dock.style.height = '';
    update();
  }
  function exit() {
    if (document.fullscreenElement === explorer) {
      document.exitFullscreen().catch(close);
    } else close();
  }
  dialog.oncancel = event => {
    event.preventDefault();
    exit();
  };
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) close();
  });
  toggle.onclick = () => {
    if (dialog.open) return exit();
    dock.style.height = dock.offsetHeight + 'px';
    dialog.append(explorer);
    dialog.showModal();
    update();
    if (document.fullscreenEnabled) explorer.requestFullscreen().catch(() => {
      // The modal is already open and provides the same controls.
    });
  };
}
