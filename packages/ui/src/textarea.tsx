import * as React from "react";
import { cn } from "cn";

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "ev-field field-sizing-content",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
