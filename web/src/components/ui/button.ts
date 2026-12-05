/**
 * Button — the shadcn-vue shape, adapted to this console's token vocabulary.
 *
 * The variants are chosen for what this console actually does: one primary action per panel, secondary
 * actions (refresh, filter), a quiet "ghost" for nav and row actions, and destructive for purge/reset.
 * There is no `link` variant because a button that navigates should be an `<a>`.
 *
 * WHY `cva` AND NOT A BAG OF IF-STATEMENTS. The variant map is the documentation: a reader can see every
 * appearance that exists, and adding a tenth one means editing this file rather than discovering an
 * ad-hoc class string in a view.
 */
import { cva, type VariantProps } from 'class-variance-authority';

export const buttonVariants = cva(
  [
    'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium',
    'transition-colors select-none',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
    'disabled:pointer-events-none disabled:opacity-50',
    '[&_svg]:size-4 [&_svg]:shrink-0',
  ].join(' '),
  {
    variants: {
      variant: {
        default: 'bg-accent text-accent-fg hover:bg-accent-hover',
        secondary: 'bg-panel-2 text-fg border border-line hover:bg-line',
        outline: 'border border-line-strong text-fg hover:bg-panel-2',
        ghost: 'text-fg-muted hover:bg-panel-2 hover:text-fg',
        destructive: 'bg-bad text-white hover:opacity-90',
        /** For the one place a button must look like a link: inline "show more". */
        link: 'text-accent underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-9 px-3 text-sm',
        sm: 'h-8 px-2.5 text-xs',
        lg: 'h-10 px-4 text-sm',
        icon: 'size-9',
        'icon-sm': 'size-8',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export type ButtonVariants = VariantProps<typeof buttonVariants>;
