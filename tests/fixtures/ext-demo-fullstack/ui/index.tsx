import React, { useState } from "react";
import { definePlugin, Tokens, Slots, type FalqPluginSdk } from "@falq/sdk";

export default definePlugin((sdk: FalqPluginSdk) => {
  function DemoPage() {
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
  }

  sdk.registerPage("/p/demo-fullstack", DemoPage, { title: "Demo Fullstack" });

  sdk.wrap(Tokens.ChatMessageFooter, ({ BuiltIn, ...props }) => (
    <div data-testid="demo-ext-footer-wrap">
      <BuiltIn {...props} />
      <span className="demo-ext-badge">ext:demo</span>
    </div>
  ));

  sdk.registerSlot(
    Slots.StatusBarRight,
    () => (
      <span className="demo-ext-status" data-testid="demo-ext-statusbar">
        demo-ext
      </span>
    ),
    { order: 50 },
  );

  sdk.registerCommand({
    id: "open",
    title: "Open Demo Fullstack Page",
    run: () => sdk.commands.exec("core:navigate", { to: "/p/demo-fullstack" }),
  });

  sdk.registerKeybinding({
    keys: "g d",
    command: "open",
    when: "view:chat",
  });
});
