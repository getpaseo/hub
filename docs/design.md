# Design

The visual contract for every surface in Hub. The look comes from Linear and Resend: one typeface, one weight, a ladder of greys for emphasis, hairline borders, no shadows on flat content, and dense controls. Tokens live in `src/styles.css`. `src/typography-policy.test.ts` enforces what a regex can see. The rest is on you.

## Type and color

- **One weight.** Everything is 400. `font-title` is the only exception, and only on surface and group titles: the page `h1`, a `Section`, `Card`, dialog, sheet, or auth card title.
- **Emphasis is color.** `foreground` for what the reader came for, `muted-foreground` for context, `extra-muted-foreground` for decoration they can miss. A record is a primary line over a muted line at the same size.
- **Size only for figures.** A number that matters is bigger, not bolder. Numbers in a column use `tabular-nums`.
- **No tracking, uppercase, arbitrary sizes or colors, or `dark:` variants.** If a role has no size, the role is wrong.
- **Inter is the only typeface.** Mono is for identifiers, URLs, keys, and code.
- **Color is state.** The page is monochrome. Hue appears in status tones, destructive actions and errors, the one `default` button on a surface, and the focus ring. The brand green is never text, and nothing is colored to say "you can click this".

## Shape and motion

- Borders are 1px `border`. Only floating layers get a shadow.
- Hover promotes color or fill, never adds a shadow or changes a border.
- Transitions are 150ms, on color and background only.
- Controls are dense. The default control height is `h-8`.

## Copy

Sentence case. Subtitles, descriptions, helper text, alerts, and empty states have no trailing period.

## Components

- **Shared first.** Screens compose `src/components/app`. If a shape is missing, add it there, then use it. Never hand-roll a card, field, table, empty state, pill, header, or key/value row in a screen.
- **One implementation of anything.** Fix the component, not the leaf.
- **One visual result.** A component owns its spacing to its neighbors, so callers never add margins. `className` is for grid placement only. If a caller needs more, the component is missing a prop or the caller is wrong.
- Screens use `ui` primitives only for buttons, inputs, textareas, selects, checkboxes, labels, and the menu or dialog parts composed inside an app component.
- State is a `StatusPill`, never `Badge` or a colored span. Time is `RelativeTime`.
- Screens have no raw `pre`, `dl`, `table`, or `details`.
- Heading levels are semantic. Never size an `h2` or `h3` with a class.
- A skeleton lives beside the component it mirrors and shares its box.
- Delete what nothing imports.

## Actions and links

Every control reads as a control at rest, without color. Pick by where it sits.

| It sits                                             | It is                                      |
| --------------------------------------------------- | ------------------------------------------ |
| The one action a surface exists for                 | `Button` (`default`)                       |
| On its own: section or card action, footer, row     | `Button variant="outline" size="sm"`       |
| An icon with no label: stepper, close, copy, kebab  | `Button variant="ghost"` at an `icon` size |
| Beside a filled or outline button, to back out      | `Button variant="ghost"`                   |
| Inside a sentence, or a pre-auth card's footer line | `Button variant="link"`                    |
| A record's name in a table cell or list row         | A plain link, `hover:underline`            |

A navigation action that stands alone is still an outline button. A record name is not styled as a link because the row is the control.
