import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@orca-cloud/react/styles.css";
import "./styles.css";
import "./device.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
