import { createRoot } from "react-dom/client";
import { Admin } from "./Admin";
import { RoomPage } from "./RoomPage";
import { Brand, Icon, IconDefs } from "./icons";
import "./styles.css";
import { installErrorReporting } from "./report";
import { InstallButton, registerServiceWorker } from "./install";

installErrorReporting();
registerServiceWorker();

function Home() {
  return (
    <div className="page center">
      <div className="card narrow hero-card">
        <Brand size={52} sub="Jonli darslar uchun videoaloqa" />
        <h1>Darsga kirish uchun o‘qituvchingiz bergan havolani oching</h1>
        <div className="feature-row">
          <span><Icon name="speaker" tone="blue" size={20} /> Tiniq ovoz</span>
          <span><Icon name="screen" tone="cyan" size={20} /> HD ekran</span>
          <span><Icon name="question" tone="amber" size={20} /> Savollar</span>
        </div>
        <InstallButton />
        <a className="btn ghost" href="/admin">Admin</a>
      </div>
    </div>
  );
}

function App() {
  const path = location.pathname;
  const m = path.match(/^\/r\/([a-z0-9]{6,24})\/?$/);
  if (m) return <RoomPage roomId={m[1]} linkKey={new URLSearchParams(location.search).get("k") || ""} />;
  if (path.startsWith("/admin")) return <Admin />;
  return <Home />;
}

createRoot(document.getElementById("root")!).render(
  <>
    <IconDefs />
    <App />
  </>,
);
