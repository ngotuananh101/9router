// Keep settings pages dynamic even if this segment moves out of the dashboard
// route group again. Route config belongs in a server layout, not a client page.
// Cached HTML can reference chunk hashes that no longer exist after a redeploy.
export const dynamic = "force-dynamic";

export default function SettingsLayout({ children }) {
  return children;
}
