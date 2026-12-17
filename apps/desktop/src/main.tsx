import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { CrashGuard, logUncaught } from "./components/Crash.tsx";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("the page has no #root element");
logUncaught();
createRoot(root).render(
  <CrashGuard>
    <App />
  </CrashGuard>,
);
