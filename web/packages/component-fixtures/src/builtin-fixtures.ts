import React from "react";
import { Button, Label, View } from "@falq/mobile-preview-shim";
import { defineFixture, FixtureRegistry } from "./index.ts";

export function createDefaultFixtureRegistry(): FixtureRegistry {
  return new FixtureRegistry([
    defineFixture({
      id: "web-status-card",
      title: "Web Status Card",
      mode: "web",
      width: 640,
      theme: "both",
      tags: ["web", "card", "panel"],
      panel: {
        placement: "panel",
        title: "Agent Status",
        body: {
          type: "card",
          title: "Agent Status",
          children: [
            { type: "text", text: "Daemon healthy" },
            { type: "badge", label: "Ready", tone: "success" },
          ],
        },
      },
      render: ({ theme }) =>
        React.createElement(
          "section",
          {
            "data-fixture": "web-status-card",
            "data-theme": theme,
            style: {
              padding: "16px",
              borderRadius: "12px",
              background: theme === "dark" ? "#141821" : "#ffffff",
              color: theme === "dark" ? "#f3f5f8" : "#0f172a",
            },
          },
          React.createElement("h2", null, "Agent Status"),
          React.createElement("p", null, "Daemon healthy"),
        ),
    }),
    defineFixture({
      id: "mobile-action-sheet",
      title: "Mobile Action Sheet",
      mode: "mobile",
      width: 390,
      theme: "both",
      tags: ["mobile", "sheet", "touch"],
      render: () =>
        React.createElement(
          View,
          { layout: { padding: 16, gap: 12 } },
          React.createElement(Label, { fontSize: 18, fontWeight: "semibold" }, "Quick Actions"),
          React.createElement(Button, { label: "Approve", tone: "primary", fullWidth: true, onPress: () => {} }),
          React.createElement(Button, { label: "Dismiss", tone: "secondary", fullWidth: true, onPress: () => {} }),
        ),
    }),
  ]);
}
