import { createRoot } from "react-dom/client";
import { Admin } from "./Admin";
import { RoomPage } from "./RoomPage";
import "./styles.css";
import { installErrorReporting } from "./report";

installErrorReporting();

function App() {
  const path = location.pathname;
  const m = path.match(/^\/r\/([a-z0-9]{6,24})\/?$/);
  if (m) return <RoomPage roomId={m[1]} linkKey={new URLSearchParams(location.search).get("k") || ""} />;
  if (path.startsWith("/admin")) return <Admin />;
  return (
    <div className="page center">
      <div className="card narrow">
        <h1>Zamonaviy Meet</h1>
        <p className="muted">Jonli dars xonasi — sinov versiyasi. Darsga kirish uchun o‘qituvchingiz bergan havoladan foydalaning.</p>
        <a className="btn ghost" href="/admin">Admin</a>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
