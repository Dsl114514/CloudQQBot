/**
 * Shared cell styling for the console's tables.
 *
 * Exported as strings rather than components so a view can put them on a `<th>`/`<td>` it already owns —
 * wrapping every cell in a component would add a DOM node per cell for no benefit, and `check:views` is
 * still the thing that catches a broken one.
 */

export const thClass = 'border-b border-line px-3 py-2 text-left font-semibold text-fg-muted whitespace-nowrap';

export const tdClass = 'border-b border-line px-3 py-2 align-top';

/** Right-aligned numeric column: tabular figures so digits line up down the column. */
export const tdNum = 'border-b border-line px-3 py-2 align-top text-right tabular';

export const thNum = 'border-b border-line px-3 py-2 text-right font-semibold text-fg-muted whitespace-nowrap';

export const rowHover = 'transition-colors hover:bg-panel-2';
