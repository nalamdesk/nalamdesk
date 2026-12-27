/**
 * Printing and "Save as PDF". The browser offers `document.title` as the file
 * name, so each printout gets its own while the print is open.
 */

/** A file name made of the parts that are known, without what a file system refuses. */
export function documentName(...parts: (string | number | null | undefined)[]): string {
  return parts
    .map((part) => String(part ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().replace(/\s+/g, '-'))
    .filter(Boolean)
    .join('-')
    .slice(0, 120) || 'NalamDesk';
}

/** `2026-12-27`, on this computer's clock. */
export function fileDate(value: Date | string | number | null | undefined): string {
  const date = value == null ? new Date() : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

let undo: (() => void) | null = null;

/** Puts the page back as it was before `preparePrint`. */
export function finishPrint(): void {
  undo?.();
  undo = null;
}

/**
 * Names the printout. With a `sheet`, only a copy of it is printed, on A4:
 * printing it where it sits would bring the dialog around it, and repeat it on
 * every page of what is behind.
 */
export function preparePrint(name: string, sheet?: HTMLElement | null): void {
  finishPrint();
  const title = document.title;
  document.title = name;
  const added: HTMLElement[] = [];
  if (sheet) {
    const root = document.createElement('div');
    root.className = 'print-root';
    root.appendChild(sheet.cloneNode(true));
    const style = document.createElement('style');
    style.textContent = `
      .print-root { display: none; }
      @page { size: A4; margin: 14mm; }
      @media print {
        html, body { height: auto !important; overflow: visible !important; margin: 0 !important; padding: 0 !important; background: #fff !important; }
        body > *:not(.print-root) { display: none !important; }
        body > .print-root { display: block; }
      }`;
    added.push(root, style);
    document.body.append(style, root);
  }
  undo = () => {
    document.title = title;
    added.forEach((element) => element.remove());
    window.removeEventListener('afterprint', finishPrint);
  };
  window.addEventListener('afterprint', finishPrint);
}
