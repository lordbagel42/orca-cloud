// A self-contained build for pages without a React build step, such as server-rendered templates.
// It bundles React, so one <script type="module"> and the stylesheet are enough:
//
//   import { mountOrcaSlicer } from "/static/orca-slicer.js";
//   const slicer = mountOrcaSlicer(document.getElementById("slicer"), { api: { baseUrl: "/orca" } });
//   await slicer.importUrl("/media/model.stl");
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { OrcaSlicer } from "./OrcaSlicer";
import { useOrcaSlicer } from "./context";
import type { OrcaSlicerProps } from "./context";
import type { WorkspaceAPI } from "./useWorkspace";

export type { OrcaSlicerProps, OrcaTheme } from "./context";
export type { OrcaFeatures, OrcaProfilesConfig, OrcaSettingsConfig } from "./config";

export interface OrcaSlicerHandle {
  /** Re-renders with new props, merged over the current ones. */
  update: (props: Partial<OrcaSlicerProps>) => void;
  /** Loads an STL, OBJ or 3MF model from a URL onto the active plate. The name defaults to the URL's file name. */
  importUrl: (url: string, name?: string, init?: RequestInit) => Promise<void>;
  /** Loads model files the page already has, such as from an <input type="file">. */
  importFiles: (files: FileList | File[]) => Promise<void>;
  unmount: () => void;
}

function Ready({ onReady }: { onReady: (ws: WorkspaceAPI) => void }) {
  const ws = useOrcaSlicer();
  useEffect(() => onReady(ws));
  return null;
}

export function mountOrcaSlicer(element: Element, props: OrcaSlicerProps): OrcaSlicerHandle {
  const root = createRoot(element);
  let current = props;
  let ws: WorkspaceAPI | null = null;
  const waiters: Array<(ws: WorkspaceAPI) => void> = [];
  const onReady = (next: WorkspaceAPI) => {
    ws = next;
    for (const resolve of waiters.splice(0)) resolve(next);
  };
  const workspace = () => (ws ? Promise.resolve(ws) : new Promise<WorkspaceAPI>((resolve) => waiters.push(resolve)));
  const render = () =>
    root.render(
      <StrictMode>
        <OrcaSlicer {...current}>
          {current.children}
          <Ready onReady={onReady} />
        </OrcaSlicer>
      </StrictMode>
    );
  render();

  return {
    update(next) {
      current = { ...current, ...next };
      render();
    },
    async importUrl(url, name, init) {
      const response = await fetch(url, init);
      if (!response.ok) throw new Error(`Could not download the model: HTTP ${response.status}`);
      const fileName = name ?? decodeURIComponent(new URL(url, location.href).pathname.split("/").pop() || "model.stl");
      const file = new File([await response.arrayBuffer()], fileName);
      await (await workspace()).importFiles([file]);
    },
    async importFiles(files) {
      await (await workspace()).importFiles(files);
    },
    unmount() {
      root.unmount();
    },
  };
}
