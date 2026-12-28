/**
 * A link's click handler for pages in this app: a plain left click changes the
 * page in place; with a modifier key or another button the browser does what
 * it would (a new tab, a new window).
 */
export function inApp(go: (path: string) => void, path: string) {
  return (e: React.MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    go(path);
  };
}
