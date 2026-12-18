import { Navigate, Route, Routes } from "react-router-dom";
import { Shell } from "./components/Shell";
import { TokenGate } from "./components/TokenGate";
import { NeedsYouPage } from "./pages/NeedsYou";
import { ContextPage } from "./pages/Context";
import { EconomicsPage } from "./pages/Economics";
import { EpicWorkspacePage } from "./pages/EpicWorkspace";
import { InboxPage } from "./pages/Inbox";
import { OnboardingPage } from "./pages/Onboarding";
import { EpicsPage } from "./pages/Epics";
import { RuntimePage } from "./pages/Runtime";
import { PlaneIntegrationPage } from "./pages/PlaneIntegration";
import { SettingsPage } from "./pages/Settings";

export function App() {
  return (
    <TokenGate>
      <Routes>
        <Route element={<Shell />}>
          <Route index element={<OnboardingPage />} />
          <Route path="runtime" element={<RuntimePage />} />
          <Route path="epics" element={<EpicsPage />} />
          <Route path="portfolio" element={<Navigate to="/epics" replace />} />
          <Route path="epics/:id" element={<EpicWorkspacePage />} />
          <Route path="economics" element={<EconomicsPage />} />
          <Route path="context" element={<ContextPage />} />
          <Route path="inbox" element={<InboxPage />} />
          <Route path="needs-you" element={<NeedsYouPage />} />
          <Route path="approvals" element={<Navigate to="/needs-you" replace />} />
          <Route path="integrations/plane" element={<PlaneIntegrationPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </TokenGate>
  );
}
