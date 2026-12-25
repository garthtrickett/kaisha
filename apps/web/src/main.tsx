import { KaishaClient } from "@kaisha/client";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { VoiceProvider } from "./Calls";
import { registerServiceWorker } from "./push";
import "./styles.css";
import { Voice } from "./voice";

const client = new KaishaClient();
const voice = new Voice(client);
void client.start();
registerServiceWorker();

const updateFocus = () => client.setFocused(document.visibilityState === "visible" && document.hasFocus());
for (const event of ["focus", "blur"]) window.addEventListener(event, updateFocus);
document.addEventListener("visibilitychange", updateFocus);
updateFocus();

// What was written while offline is only here until it's saved.
window.addEventListener("beforeunload", (e) => {
  if (Object.keys(client.getState().unsaved).length) e.preventDefault();
});

// A clicked notification asks the open window to go to its message.
navigator.serviceWorker?.addEventListener("message", (e: MessageEvent<{ open?: unknown }>) => {
  if (typeof e.data?.open === "string") location.hash = e.data.open;
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VoiceProvider value={voice}>
      <App client={client} />
    </VoiceProvider>
  </StrictMode>,
);
