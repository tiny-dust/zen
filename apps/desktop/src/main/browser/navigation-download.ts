function withoutFragment(url: string): string {
  try {
    const normalized = new URL(url);
    normalized.hash = "";
    return normalized.href;
  } catch {
    return url;
  }
}

/** Electron can reject loadURL before emitting will-download for the same response. */
export function watchNavigationDownload(wc: Electron.WebContents, url: string) {
  const session = wc.session;
  const target = withoutFragment(url);
  let resolveDownload: (download: boolean) => void = () => undefined;
  const result = new Promise<boolean>((resolve) => {
    resolveDownload = resolve;
  });
  const onDownload = (_event: Electron.Event, item: Electron.DownloadItem, sender: Electron.WebContents) => {
    const [initial] = item.getURLChain();
    if (sender === wc && withoutFragment(initial || item.getURL()) === target) resolveDownload(true);
  };
  session.on("will-download", onDownload);

  return {
    async wait(ms: number): Promise<boolean> {
      const timer = setTimeout(() => resolveDownload(false), ms);
      try {
        return await result;
      } finally {
        clearTimeout(timer);
      }
    },
    dispose(): void {
      session.removeListener("will-download", onDownload);
      resolveDownload(false);
    },
  };
}
