/// <reference types="vite/client" />
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@lordbagel42/orca-react/styles.css";
import "./styles.css";
import "./device.css";
import { App } from "./App";

function render(node: ReactNode) {
  createRoot(document.getElementById("root")!).render(<StrictMode>{node}</StrictMode>);
}

// Dev-only example of embedding the library: two instances in a host page (left out of production builds).
if (import.meta.env.DEV && location.pathname === "/embed-demo") {
  void import("./dev/EmbedDemo").then(({ EmbedDemo }) => render(<EmbedDemo />));
} else {
  render(<App />);
}
