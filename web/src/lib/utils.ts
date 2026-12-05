/**
 * Class-name merge, the one helper every shadcn-vue component needs.
 *
 * `clsx` flattens conditionals into a list; `tailwind-merge` then resolves CONFLICTS the way Tailwind
 * itself would — so a caller passing `class="px-6"` to a component whose default is `px-3` gets `px-6`
 * rather than both, with the winner decided by CSS order rather than intent.
 *
 * That second half is the part that matters: without it, overriding a component's padding from the
 * outside is unreliable, and people work around it by copying the component. Copying is what makes a
 * component library unmaintainable.
 */
import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
