import { selectMiddleParagraph } from '../../tests/perf/middle-caret.ts';

declare global {
  interface Window {
    __rzPerfSelectMiddle: typeof selectMiddleParagraph;
  }
}

window.__rzPerfSelectMiddle = selectMiddleParagraph;
