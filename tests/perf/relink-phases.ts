// Снимок только в WebDriver: счётчики DOM и времена, без содержимого документов.
// Никаких дополнительных подписок на события ядра и вызовов его команд.
interface WindowPhases {
  click: number; frame: number; successDom: number | null; heapBefore: number | null; heapAfter: number | null;
  visibility: [number, string][]; frameGaps: [number, number][]; longTasks: [number, number][];
}
declare global {
  interface Window {
    __rzRelinkWindow?: { interval(start: number, end: number): void; finish(): WindowPhases };
  }
}

export function watchRenameWindow(): void {
  const notifications = document.querySelector('.notifications');
  if (!notifications || !window.__rzRelinkProfile) throw new Error('Нет области уведомлений или диагностической сборки WebDriver');
  const existing = new Set(notifications.querySelectorAll('.notice'));
  let successDom: number | null = null;
  let click = 0;
  let frame = 0;
  const observer = new MutationObserver(() => {
    if (successDom !== null) return;
    const found = Array.from(notifications.querySelectorAll('.notice[data-tone="success"]')).some((node) =>
      !existing.has(node) && /Ссылки обновлены в 100 заметках/u.test(node.textContent ?? ''));
    if (found) successDom = performance.now();
  });
  observer.observe(notifications, { childList: true, characterData: true, subtree: true });
  const visibility: [number, string][] = [];
  const visible = () => { visibility.push([performance.now(), document.visibilityState]); };
  visible();
  document.addEventListener('visibilitychange', visible);
  const longTasks: [number, number][] = [];
  let taskObserver: PerformanceObserver | undefined;
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    taskObserver = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) longTasks.push([e.startTime, e.duration]);
    });
    taskObserver.observe({ entryTypes: ['longtask'] });
  }
  const heap = () => (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null;
  const heapBefore = heap();
  const frameGaps: [number, number][] = [];
  let last = performance.now();
  let handle = 0;
  const sample = () => {
    const at = performance.now();
    if (at - last >= 50) frameGaps.push([last, at - last]);
    last = at;
    handle = requestAnimationFrame(sample);
  };
  handle = requestAnimationFrame(sample);
  window.__rzRelinkProfile.start();
  window.__rzRelinkWindow = {
    interval(start, end) { click = start; frame = end; },
    finish() {
      cancelAnimationFrame(handle);
      observer.disconnect();
      document.removeEventListener('visibilitychange', visible);
      for (const e of taskObserver?.takeRecords() ?? []) longTasks.push([e.startTime, e.duration]);
      taskObserver?.disconnect();
      delete window.__rzRelinkWindow;
      return { click, frame, successDom, heapBefore, heapAfter: heap(), visibility, frameGaps, longTasks };
    },
  };
}
