"use strict";

(function () {
  const STORE_PREFIX = "keypdf.sidebar.v1:";
  const TAB_TITLES = {
    pages: "Pages",
    layers: "Layers",
    bookmarks: "Bookmarks",
    annotations: "Notes"
  };

  function currentPage() {
    if (typeof window.__pdfGetCurrentPageNumber === "function") {
      return Math.max(1, Number(window.__pdfGetCurrentPageNumber()) || 1);
    }
    const input = document.getElementById("pageSel");
    return Math.max(1, Number(input && input.value) || 1);
  }

  function pageCount() {
    if (typeof window.__pdfGetPageCount === "function") {
      return Math.max(0, Number(window.__pdfGetPageCount()) || 0);
    }
    const input = document.getElementById("pageSel");
    return Math.max(0, Number(input && input.max) || 0);
  }

  function documentKey() {
    const name = window.__currentPdfFileName__ || "untitled.pdf";
    const count = pageCount();
    const size = window.__pdfFileBytes && Number(window.__pdfFileBytes.length) || 0;
    return `${STORE_PREFIX}${name}:${count}:${size}`;
  }

  function emptyState() {
    return { bookmarks: [], notes: [] };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(documentKey());
      const parsed = raw ? JSON.parse(raw) : emptyState();
      return {
        bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
        notes: Array.isArray(parsed.notes) ? parsed.notes : []
      };
    } catch (_) {
      return emptyState();
    }
  }

  function saveState(state) {
    try {
      localStorage.setItem(documentKey(), JSON.stringify(state || emptyState()));
    } catch (_) {}
  }

  function goToPage(page) {
    const safe = Math.max(1, Math.min(pageCount() || page, Math.floor(Number(page) || 1)));
    if (typeof window.__pdfGoToPageNumber === "function") {
      window.__pdfGoToPageNumber(safe);
      return;
    }
    const input = document.getElementById("pageSel");
    if (input) {
      input.value = String(safe);
      input.dispatchEvent(new Event("change"));
    }
  }

  function setActiveTab(tab) {
    const next = TAB_TITLES[tab] ? tab : "pages";
    document.querySelectorAll(".side-tab").forEach((el) => {
      el.classList.toggle("active", el.dataset.sideTab === next);
    });
    document.querySelectorAll(".side-pane").forEach((el) => {
      el.classList.toggle("active", el.dataset.sidePane === next);
    });
    const title = document.getElementById("sidePanelTitle");
    if (title) title.textContent = TAB_TITLES[next] || "Pages";
    const pageSel = document.getElementById("pageSel");
    if (pageSel) pageSel.style.display = next === "pages" ? "" : "none";
    const append = document.querySelector(".plus-wrap");
    if (append) append.style.display = next === "pages" ? "" : "none";
    renderSidebarState();
  }

  function makeButton(label, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "side-mini-btn";
    btn.textContent = label;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function formatDate(value) {
    try {
      return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    } catch (_) {
      return "";
    }
  }

  function renderBookmarks(state) {
    const list = document.getElementById("bookmarkList");
    if (!list) return;
    list.innerHTML = "";
    const bookmarks = (state.bookmarks || []).slice().sort((a, b) => (a.page || 0) - (b.page || 0));
    if (!bookmarks.length) {
      const empty = document.createElement("div");
      empty.className = "side-empty";
      empty.textContent = "No bookmarks yet.";
      list.appendChild(empty);
      return;
    }
    for (const bookmark of bookmarks) {
      const row = document.createElement("div");
      row.className = "side-row";
      const main = document.createElement("div");
      main.className = "side-row-main";
      main.addEventListener("click", () => goToPage(bookmark.page));
      const title = document.createElement("div");
      title.className = "side-row-title";
      title.textContent = bookmark.title || `Page ${bookmark.page}`;
      const meta = document.createElement("div");
      meta.className = "side-row-meta";
      meta.textContent = `Page ${bookmark.page}`;
      main.appendChild(title);
      main.appendChild(meta);
      row.appendChild(main);
      row.appendChild(makeButton("Remove", () => {
        const next = loadState();
        next.bookmarks = next.bookmarks.filter((item) => item.id !== bookmark.id);
        saveState(next);
        renderSidebarState();
      }));
      list.appendChild(row);
    }
  }

  function renderNotes(state) {
    const list = document.getElementById("noteList");
    if (!list) return;
    list.innerHTML = "";
    const notes = (state.notes || []).slice().sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    if (!notes.length) {
      const empty = document.createElement("div");
      empty.className = "side-empty";
      empty.textContent = "No notes yet.";
      list.appendChild(empty);
      return;
    }
    for (const note of notes) {
      const row = document.createElement("div");
      row.className = "side-row";
      const main = document.createElement("div");
      main.className = "side-row-main";
      main.addEventListener("click", () => goToPage(note.page));
      const title = document.createElement("div");
      title.className = "side-row-title";
      title.textContent = `Page ${note.page}`;
      const meta = document.createElement("div");
      meta.className = "side-row-meta";
      meta.textContent = formatDate(note.updatedAt);
      const body = document.createElement("div");
      body.className = "side-row-body";
      body.textContent = note.text || "";
      main.appendChild(title);
      main.appendChild(meta);
      row.appendChild(main);
      row.appendChild(makeButton("Remove", () => {
        const next = loadState();
        next.notes = next.notes.filter((item) => item.id !== note.id);
        saveState(next);
        renderSidebarState();
      }));
      row.appendChild(body);
      list.appendChild(row);
    }
  }

  function renderSidebarState() {
    const state = loadState();
    renderBookmarks(state);
    renderNotes(state);
  }

  function addBookmark() {
    if (!pageCount()) {
      alert("Open a PDF before adding bookmarks.");
      return;
    }
    const page = currentPage();
    const state = loadState();
    const existing = state.bookmarks.find((item) => item.page === page);
    if (existing) {
      existing.updatedAt = new Date().toISOString();
    } else {
      state.bookmarks.push({
        id: `bookmark_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        page,
        title: `Page ${page}`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
    }
    saveState(state);
    renderSidebarState();
  }

  function addNote() {
    if (!pageCount()) {
      alert("Open a PDF before adding notes.");
      return;
    }
    const input = document.getElementById("noteInput");
    const text = String(input && input.value || "").trim();
    if (!text) return;
    const state = loadState();
    state.notes.push({
      id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      page: currentPage(),
      text,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    saveState(state);
    if (input) input.value = "";
    renderSidebarState();
  }

  function bind() {
    document.querySelectorAll(".side-tab").forEach((tab) => {
      if (tab.dataset.sideTabBound === "1") return;
      tab.dataset.sideTabBound = "1";
      tab.addEventListener("click", () => setActiveTab(tab.dataset.sideTab));
    });
    document.getElementById("addBookmarkBtn")?.addEventListener("click", addBookmark);
    document.getElementById("addNoteBtn")?.addEventListener("click", addNote);
    document.getElementById("pageSel")?.addEventListener("change", renderSidebarState);
    const pageSel = document.getElementById("pageSel");
    if (pageSel) {
      new MutationObserver(renderSidebarState).observe(pageSel, { attributes: true, attributeFilter: ["value", "max"] });
    }
    window.__pdfRenderSidebarTabs = renderSidebarState;
    setActiveTab("pages");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind, { once: true });
  } else {
    bind();
  }
})();
