import {type ExtraTools, fail, ok, toolFromDef} from '@n8n-werk/core';
import {
  SHOW_VIEW,
  ShowViewInput,
  checkView,
  viewComponentsPrompt,
} from '@n8n-werk/protocol/host-api/views';

/**
 * show_view: a card drawn by the app from a json-render spec. Nothing is saved or rendered out of sight: the spec is
 * checked here and the renderer draws it straight from the call's input, so it shows as soon as the call ends.
 */
export function viewTools({onShown}: {onShown?: () => void} = {}): ExtraTools {
  const components = viewComponentsPrompt();

  return {
    tools: {
      [SHOW_VIEW]: toolFromDef({
        description: [
          "Render structured information as a native inline card in the reply using the app's UI components: lists, statuses, comparisons, numbers, schedules, tracking, forms, or quick picks whose buttons reply back or open links.",
          'The card has a header (icon, title, meta, right or status), a panel of bands and a footer (source, buttons). spec is a flat tree: {root: "<key>", elements: {"<key>": {type, props, children?: ["<key>"], on?: {press: {action, params}}}}}. Make the root a Stack: each child is one band (usually Rows, Headline, Stats, Days, Events, Fields, Text), and trailing Buttons become the footer. Use a Tabs root to switch between dates or ranges. Actions: reply {text} sends text as the user\'s next message; open {url} opens a link, or a thread in Boxy when url is werk://thread/<id>.',
          "Keep it to what the user asked: a handful of rows, real values, no filler. Put details behind a Row's children rather than in more rows.",
          components,
        ].join('\n\n'),
        schema: ShowViewInput,
        async run(input) {
          const checked = checkView(input.spec);
          if (!checked.ok)
            return fail(
              `The view has problems; fix them and call ${SHOW_VIEW} again:\n${checked.problems.map(p => `- ${p}`).join('\n')}`,
            );

          onShown?.();

          return ok(
            `Showing "${input.title}" with ${Object.keys(checked.spec.elements).length} elements. Don't repeat what it shows in your reply.`,
            input.title,
          );
        },
      }),
    },
    sections: [],
  };
}
