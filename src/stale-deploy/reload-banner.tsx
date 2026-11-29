import { RefreshCw } from "lucide-react";
import { useSyncExternalStore } from "react";

import { FloatingNotice } from "../components/app/floating-notice.js";
import { Button } from "../components/ui/button.js";
import { isTabStale, subscribeToStaleDeploy } from "./tab-state.js";

function reloadPage(): void {
  window.location.reload();
}

// Created once: neither the glyph nor the action ever changes.
const RELOAD_GLYPH = <RefreshCw />;
const RELOAD_ACTION = (
  <Button type="button" size="sm" variant="outline" onClick={reloadPage}>
    Reload
  </Button>
);

/**
 * Shown once this tab learns the server runs a newer build. It never reloads on its own, so a
 * half-written form survives until the reader chooses to reload. The server render is always
 * empty, so hydration never sees it.
 */
export function ReloadBanner() {
  const stale = useSyncExternalStore(subscribeToStaleDeploy, isTabStale, () => false);
  if (!stale) return null;
  return (
    <FloatingNotice icon={RELOAD_GLYPH} title="Hub was updated" action={RELOAD_ACTION}>
      <p>Reload this page to keep working</p>
    </FloatingNotice>
  );
}
