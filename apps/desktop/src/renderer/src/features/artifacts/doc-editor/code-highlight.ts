import type {Node as PmNode} from '@tiptap/pm/model';
import {Plugin, PluginKey} from '@tiptap/pm/state';
import {Decoration, DecorationSet} from '@tiptap/pm/view';
import {Extension} from '@tiptap/react';

import {
  highlightTokensAsync,
  highlightTokensSync,
  isSafeToHighlight,
  languageFor,
} from '@/lib/syntax';

const codeHighlightKey = new PluginKey<DecorationSet>('codeBlockHighlight');

interface UnloadedBlock {
  lang: string;
  code: string;
}

function buildDecorations(doc: PmNode): {
  decorations: DecorationSet;
  unloaded: UnloadedBlock[];
} {
  const decos: Decoration[] = [];
  const unloaded: UnloadedBlock[] = [];

  doc.descendants((node, pos) => {
    if (node.type.name !== 'codeBlock') return;
    const rawAttr =
      typeof node.attrs.language === 'string' ? node.attrs.language.trim() : '';

    const rawLang = rawAttr.split(/\s+/)[0] ?? '';

    const lang = languageFor(rawLang);
    decos.push(
      Decoration.node(pos, pos + node.nodeSize, {
        class: 'shiki-code',
        ...(rawLang ? {'data-lang': rawLang} : {}),
      }),
    );

    if (!lang) return;

    const code = node.textContent;
    if (!code || !isSafeToHighlight(code)) return;

    const tokenLines = highlightTokensSync(code, lang);

    if (!tokenLines) {
      unloaded.push({lang, code});

      return;
    }

    const basePos = pos + 1;
    const maxPos = pos + node.nodeSize - 1;

    for (const line of tokenLines) {
      for (const tok of line) {
        if (!tok.className || !tok.content) continue;
        const from = basePos + tok.offset;
        const to = from + tok.content.length;

        if (to <= maxPos) {
          decos.push(Decoration.inline(from, to, {class: tok.className}));
        }
      }
    }
  });

  return {decorations: DecorationSet.create(doc, decos), unloaded};
}

/** Highlights Tiptap codeBlock nodes using the shared Shiki JS-engine tokenizer. */
export const CodeBlockHighlight = Extension.create({
  name: 'codeBlockHighlight',
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: codeHighlightKey,
        state: {
          init: (_, state) => buildDecorations(state.doc).decorations,
          apply: (tr, prev, _, newState) => {
            if (!tr.docChanged && !tr.getMeta(codeHighlightKey)) return prev;

            return buildDecorations(newState.doc).decorations;
          },
        },
        view(editorView) {
          const inflight = new Set<string>();

          const loadMissing = () => {
            const {unloaded} = buildDecorations(editorView.state.doc);

            for (const {lang, code} of unloaded) {
              if (inflight.has(lang)) continue;
              inflight.add(lang);
              void highlightTokensAsync(code, lang).then(res => {
                inflight.delete(lang);

                if (!editorView.isDestroyed && res) {
                  editorView.dispatch(
                    editorView.state.tr.setMeta(codeHighlightKey, true),
                  );
                }
              });
            }
          };

          loadMissing();

          return {
            update: loadMissing,
          };
        },
        props: {
          decorations(state) {
            return codeHighlightKey.getState(state) ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});
