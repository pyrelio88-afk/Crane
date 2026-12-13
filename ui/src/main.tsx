import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/open-runde/400.css";
import "@fontsource/open-runde/500.css";
import "@fontsource/open-runde/600.css";
import "./styles/tokens.css";
import "./styles/workspace.css";
import "./styles/modes.css";
import "./styles/r176.css";
import "./components/ui/status-dot.css";
import "./components/ui/badge.css";
import "./components/ui/skeleton.css";
import "./components/ui/overlay.css";
import "./components/ui/button.css";
import "./styles/r177.css";
import "./styles/r177-bot-net.css";
import "./components/ui/empty-state.css";
import "./styles/r178.css";
import "./styles/r179.css";
import "./modes/bot/bot-inspector.css";
import "./components/crane-avatar.css";
import "./styles/system.css";
import "./styles/desk.css";
import { initSavedAppearance } from "./lib/appearance.ts";
import { App } from "./App.tsx";
import { installOverflowTitles } from "./lib/overflow-title.ts";

initSavedAppearance();
installOverflowTitles();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
