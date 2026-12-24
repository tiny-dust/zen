import type { VariantProps } from 'class-variance-authority'
import { cva } from 'class-variance-authority'

export { default as Button } from './Button.vue'

export const buttonVariants = cva(
  'aria-invalid:border-destructive dark:aria-invalid:border-destructive/50 rounded-[var(--radius-md)] border border-transparent bg-clip-padding text-sm font-medium active:not-aria-[haspopup]:translate-y-px focus-visible:border-ring [&_svg:not([class*=size-])]:size-4 group/button inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-[color,background-color,opacity] outline-none select-none disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        toolbar: 'rounded-[var(--radius-sm)] text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)] aria-expanded:bg-[var(--color-menu-active)] aria-pressed:bg-[var(--color-menu-active)] aria-[current=page]:bg-[var(--color-menu-active)] aria-[current=page]:text-[var(--color-accent)]',
        default: 'bg-primary text-primary-foreground hover:bg-primary/90 aria-expanded:bg-primary/90',
        outline: 'border-border bg-[var(--color-np-btn-bg)] text-foreground hover:bg-[var(--color-menu-hover)] hover:text-foreground aria-expanded:bg-[var(--color-menu-hover)] aria-expanded:text-foreground',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground',
        ghost: 'hover:bg-muted hover:text-foreground dark:hover:bg-muted/50 aria-expanded:bg-muted aria-expanded:text-foreground',
        destructive: 'bg-destructive/10 hover:bg-destructive/20 dark:bg-destructive/20 text-destructive dark:hover:bg-destructive/30',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        'default': 'h-[var(--control-h-ms)] gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        'xs': 'h-[var(--control-h-xs)] gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*=size-])]:size-3',
        'sm': 'h-[var(--control-h-sm)] gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*=size-])]:size-3.5',
        'lg': 'h-[var(--control-h-md)] gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        'icon': 'size-[var(--control-h-ms)]',
        'icon-xs': 'size-[var(--control-h-xs)] rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*=size-])]:size-3',
        'icon-sm': 'size-[var(--control-h-sm)] rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg',
        'icon-lg': 'size-[var(--control-h-md)]',
      },
    },
    compoundVariants: [
      {
        // 图标按钮：hover 只高亮图标，不出现底色（! 用于压过各 variant 的 hover 底色）
        variant: ['default', 'outline', 'secondary', 'ghost', 'destructive', 'link'],
        size: ['icon', 'icon-xs', 'icon-sm', 'icon-lg'],
        class: 'hover:bg-transparent! dark:hover:bg-transparent! hover:text-foreground',
      },
    ],
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)
export type ButtonVariants = VariantProps<typeof buttonVariants>
