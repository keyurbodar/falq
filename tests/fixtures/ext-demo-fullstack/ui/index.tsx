import React, { useState } from "react";
import { Tokens, Slots, type FalqPluginSdk } from "@falq/sdk";

export default function activate(sdk: FalqPluginSdk) {
  sdk.registerPage("/p/demo-fullstack", {
    title: "Demo Fullstack",
    component: function DemoPage() {
      const [status, setStatus] = useState<string>("idle");
      const [crash, setCrash] = useState(false);
      if (crash) {
        throw new Error("intentional demo plugin render crash");
      }
      return (
        <div className="demo-ext-page" data-testid="demo-ext-page">
          <h1>Falq Fullstack Plugin Proof</h1>
          <p data-testid="demo-ext-rpc-status">{status}</p>
          <button
            type="button"
            data-testid="demo-ext-ping-btn"
            onClick={async () => {
              const res = await sdk.rpc<{ ok: boolean; count: number }>("ping", { note: "hello-lua" });
              setStatus(`pong:${res.count}`);
            }}
          >
            Ping Lua RPC
          </button>
          <button type="button" data-testid="demo-ext-crash-btn" onClick={() => setCrash(true)}>
            Trigger Crash Fallback
          </button>
        </div>
      );
    },
  });

  sdk.wrap(Tokens.ChatMessageFooter, ({ BuiltIn, ...props }) => (
    <div data-testid="demo-ext-footer-wrap">
      <BuiltIn {...props} />
      <span className="demo-ext-badge">ext:demo</span>
    </div>
  ));

  sdk.registerSlot(Slots.StatusBarRight, {
    order: 50,
    component: () => (
      <span className="demo-ext-status" data-testid="demo-ext-statusbar">
        demo-ext
      </span>
    ),
  });

  sdk.registerCommand({
    id: "demo-fullstack:open",
    title: "Open Demo Fullstack Page",
    run: () => sdk.commands.exec("core:navigate", { to: "/p/demo-fullstack" }),
  });

  sdk.registerKeybinding({
    chord: "g d",
    command: "demo-fullstack:open",
    when: "view:chat",
  });
}
