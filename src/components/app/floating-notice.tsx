import type { ReactNode } from "react";

import { Alert } from "../ui/alert.js";

/**
 * A notice about the whole app rather than the screen under it, so it floats over the page's
 * bottom edge instead of standing in the page stack. It is announced politely: whatever it
 * reports has already happened, and it should not cut off what a screen reader is saying.
 */
export function FloatingNotice({
  icon,
  title,
  action,
  children,
}: {
  icon: ReactNode;
  title: string;
  /** The one thing to do about it, at the far edge. */
  action: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="fixed inset-x-4 bottom-4 z-50 sm:left-auto sm:w-96">
      <Alert role="status" variant="floating" icon={icon} title={title} action={action}>
        {children}
      </Alert>
    </div>
  );
}
