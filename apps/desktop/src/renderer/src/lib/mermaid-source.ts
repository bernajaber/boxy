/** Asks a Mermaid block, on its element, to show its source instead of the diagram. */
export const SHOW_SOURCE_EVENT = 'n8n-werk:show-diagram-source';

/** Shows the source `node` is in, when its diagram is shown instead. */
export function showDiagramSource(node: Node): void {
  const el = node instanceof Element ? node : node.parentElement;
  el?.closest('[data-diagram-source]')?.dispatchEvent(
    new CustomEvent(SHOW_SOURCE_EVENT),
  );
}
