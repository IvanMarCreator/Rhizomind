export interface DisplayChange {
  from: string;
  to: string;
}

/** Самодостаточная функция WebDriver. Без второго аргумента проверяет готовность.
 * При ответе повторяет ту же проверку и нажимает кнопку до возврата в цикл событий. */
export async function readyQuestion(change: DisplayChange, progressRequired: boolean | null = null): Promise<boolean | number> {
  const dialog = document.querySelector('[data-testid="rename-dialog"]');
  if (!dialog || dialog.querySelector('.change .from')?.textContent !== change.from ||
      dialog.querySelector('.change .to')?.textContent !== change.to) return false;
  const update = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Обновить ссылки');
  if (!update || update.disabled) return false;
  const box = update.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  if (typeof update.checkVisibility === 'function') {
    if (!update.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
  } else {
    if (getComputedStyle(update).visibility !== 'visible') return false;
    for (let node: HTMLElement | null = update; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
    }
  }
  if (progressRequired === null) return true;
  const question = dialog.querySelector('h2')?.textContent ?? '';
  const expected = Number(/ссыла(?:ется|ются) (\d+) замет/u.exec(question)?.[1]);
  if (!Number.isInteger(expected) || (progressRequired ? expected < 2 : expected !== 100)) throw new Error(question);
  const prior = new Set(document.querySelectorAll('.notice'));
  const started = performance.now();
  let progress = false;
  update.click();
  while (performance.now() - started < 120_000) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const notices = [...document.querySelectorAll<HTMLElement>('.notice[data-tone]')].filter((node) => !prior.has(node));
    const warning = notices.find((node) => node.dataset.tone === 'warning');
    if (warning) throw new Error(warning.textContent ?? 'Ошибка обновления');
    for (const current of notices) {
      if (current.dataset.tone === 'progress' && current.getBoundingClientRect().height > 0) progress = true;
      if (current.dataset.tone === 'success' && current.textContent?.includes('Ссылки обновлены в')) {
        if (progressRequired && !progress) throw new Error('При переносе не показан ход обновления ссылок');
        const written = Number(/Ссылки обновлены в (\d+) замет/u.exec(current.textContent)?.[1]);
        if (written !== expected) throw new Error(`${question}; ${current.textContent}`);
        const elapsed = performance.now() - started;
        if (!progressRequired) window.__rzRelinkWindow?.interval(started, started + elapsed);
        return elapsed;
      }
    }
  }
  throw new Error('Нет уведомления об обновлении ссылок');
}

/** Уведомление ядра приходит до возврата entry_rename. Перетаскивание
 * разрешено только после завершения редактирования имени в самом дереве. */
export function renameShownInTree(change: DisplayChange): boolean {
  const tree = document.querySelector('[role="tree"]');
  if (!tree || tree.querySelector('input[aria-label="Новое имя"]') || document.querySelector('[aria-modal="true"]')) return false;
  const rows = Array.from(tree.querySelectorAll('[role="treeitem"][aria-level="1"]'), (row) => row.getAttribute('aria-label'));
  return rows.includes(change.to) && !rows.includes(change.from);
}
