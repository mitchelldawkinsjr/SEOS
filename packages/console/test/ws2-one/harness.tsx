import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { EpicRows } from "../../src/ws2-one/EpicRows";
import "../../src/styles.css";

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <MemoryRouter initialEntries={["/epics"]}>
      <main className="main">
        <div className="page">
          <header className="page-head">
            <h1>Epics</h1>
          </header>
          <section className="panel" aria-label="Epics">
            <EpicRows />
          </section>
        </div>
      </main>
    </MemoryRouter>,
  );
}
