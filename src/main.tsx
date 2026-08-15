import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installDevBridge } from "./devBridge";
import "./styles.css";

// No-op inside Electron: the preload bridge is already installed.
const preview = installDevBridge();
if (preview) document.documentElement.dataset.preview = "1";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>
);
