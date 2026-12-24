import { useNavigate, type AnyRouter } from "@tanstack/react-router";

import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";

export function isSidebarUtilityPage(pathname: string) {
  return /^\/workflows\/?$/.test(pathname);
}

let mainAppHref: string | null = null;

/** Remembers where the utility pages lead back to. */
export function startMainAppLocationTracking(router: AnyRouter): () => void {
  const record = () => {
    const { href, pathname } = router.state.location;
    if (!isSidebarUtilityPage(pathname)) mainAppHref = withoutAssistantCitationHash(href);
  };
  record();
  return router.subscribe("onResolved", record);
}

export function useNavigateToMainApp() {
  const navigate = useNavigate();
  return () => navigate({ href: mainAppHref ?? "/" });
}
