import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";
import { Portal } from "./Portal";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Portal />
  </StrictMode>,
);
