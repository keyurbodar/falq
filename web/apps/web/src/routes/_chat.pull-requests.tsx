import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/pull-requests")({
  beforeLoad: async () => {
    throw redirect({ to: "/", replace: true });
  },
  component: () => null,
});
