import type { VariantProps } from "class-variance-authority";
import { cva } from "class-variance-authority";

export { default as Tag } from "./Tag.vue";

export const tagVariants = cva("zen-tag border border-transparent", {
  variants: {
    variant: {
      default: "bg-primary text-primary-foreground",
      secondary: "bg-secondary text-secondary-foreground",
      destructive: "bg-destructive/10 text-destructive dark:bg-destructive/20",
      outline: "border-border text-foreground",
      ghost: "text-muted-foreground",
      link: "text-primary underline-offset-4 hover:underline",
    },
  },
  defaultVariants: { variant: "default" },
});

export type TagVariants = VariantProps<typeof tagVariants>;
export type TagSize = "compact" | "default" | "attachment";
