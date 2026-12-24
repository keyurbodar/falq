import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/issues")({
  beforeLoad: async () => {
    throw redirect({ to: "/", replace: true });
  },
  component: () => null,
});
