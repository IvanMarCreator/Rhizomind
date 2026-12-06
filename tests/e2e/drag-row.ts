/**
 * Перетаскивание строки дерева событиями HTML5 (dragstart → dragover → drop):
 * действия WebDriver не порождают событий перетаскивания HTML5 ни в
 * msedgedriver, ни в WebKitWebDriver.
 */
export async function dragRow(browser: WebdriverIO.Browser, from: string, to: string) {
  return browser.execute(
    (source, target) => {
      const find = (name: string) => {
        const element = document.querySelector(`[role="treeitem"][aria-label="${name}"]`);
        if (!element) throw new Error(`нет строки ${name}`);
        return element;
      };
      const data = new DataTransfer();
      const fire = (element: Element, type: string) =>
        element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
      const [start, end] = [find(source), find(target)];
      const started = fire(start, 'dragstart');
      fire(end, 'dragenter');
      // preventDefault на dragover разрешает перенос, на drop — подтверждает
      // обработку приложением. dragstart, наоборот, не должен быть отменён.
      const allowed = !fire(end, 'dragover');
      const handled = !fire(end, 'drop');
      fire(start, 'dragend');
      return { started, allowed, handled };
    },
    from,
    to,
  );
}
