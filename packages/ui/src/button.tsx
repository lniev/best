import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";

const buttonVariants = cva("ev-button group/button", {
  variants: {
    variant: {
      default: "ev-button-primary",
      outline: "ev-button-outline",
      secondary: "ev-button-secondary",
      ghost: "ev-button-ghost",
      destructive: "ev-button-destructive",
      link: "ev-button-link",
    },
    size: {
      default: "",
      xs: "ev-button-xs",
      sm: "ev-button-sm",
      lg: "ev-button-lg",
      icon: "ev-icon-button",
      "icon-xs": "ev-icon-button ev-button-xs",
      "icon-sm": "ev-icon-button ev-button-sm",
      "icon-lg": "ev-icon-button ev-button-lg",
    },
  },
  defaultVariants: { variant: "default", size: "default" },
});

type ButtonProps = ButtonPrimitive.Props &
  VariantProps<typeof buttonVariants> & { loading?: boolean };

function Button({
  className,
  variant,
  size,
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  const classes = buttonVariants({ variant, size });
  return (
    <ButtonPrimitive
      data-slot="button"
      {...props}
      disabled={loading || disabled}
      aria-busy={loading || props["aria-busy"]}
      data-loading={loading || undefined}
      className={
        typeof className === "function"
          ? (state) => cn(classes, className(state))
          : cn(classes, className)
      }
    >
      {loading ? <span className="ev-loading-label">{children}</span> : children}
    </ButtonPrimitive>
  );
}

const iconSizes = {
  default: "icon",
  xs: "icon-xs",
  sm: "icon-sm",
  lg: "icon-lg",
} as const;

type IconButtonProps = Omit<ButtonProps, "size"> &
  { size?: keyof typeof iconSizes } &
  ({ "aria-label": string } | { "aria-labelledby": string });

function IconButton({ size = "default", variant = "ghost", ...props }: IconButtonProps) {
  return (
    <Button
      data-slot="icon-button"
      variant={variant}
      size={iconSizes[size]}
      {...props}
    />
  );
}

export { Button, IconButton, buttonVariants, type ButtonProps, type IconButtonProps };
