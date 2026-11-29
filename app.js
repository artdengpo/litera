const STORAGE_KEY = "litera.books.v1";
const $ = (selector) => document.querySelector(selector);
const views = ["auth", "library", "create", "book", "plan", "editor"];
let books = loadBooks();
let activeBookId = null;
let activeChapterId = null;
let toastTimer;
let cloudClient = null;
let cloudSession = null;
let cloudUserId = null;
let cloudEnabled = false;
let storageKey = STORAGE_KEY;
let cloudSaveTimer;
let passwordRecoveryMode = new URLSearchParams(window.location.hash.slice(1)).get("type") === "recovery";

function loadBooks() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

function persist() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(books));
  } catch {
    showToast("Не удалось сохранить. Возможно, в браузере закончилось место.", true);
    return false;
  }
  if (cloudClient && cloudSession && cloudUserId) {
    const book = getActiveBook();
    if (book) {
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = setTimeout(() => {
        void cloudClient.from("books").upsert({
          id: book.id,
          owner: cloudUserId,
          book,
          updated_at: new Date().toISOString()
        }).then(({ error }) => {
          if (error) showToast(`Не удалось сохранить в Supabase: ${error.message}`, true);
        }).catch((error) => {
          showToast(`Не удалось сохранить в Supabase: ${error.message || error}`, true);
        });
      }, 700);
    }
  }
  return true;
}

function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function showToast(message, error = false) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.toggle("error", error);
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 3200);
}

function setView(name, breadcrumb) {
  if (cloudEnabled && !cloudSession && name !== "auth") name = "auth";
  for (const view of views) $(`#${view}-view`).classList.toggle("active", view === name);
  $("#breadcrumb-current").textContent = breadcrumb || ({
    auth: "Вход",
    library: "Мои книги", create: "Новая книга", book: getActiveBook()?.title || "Книга",
    plan: "План истории", editor: "Редактор главы"
  })[name];
  $("#nav-library").classList.toggle("active", name === "library" || name === "book");
  $("#nav-create").classList.toggle("active", name === "create");
  $("#top-create").hidden = name === "auth";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function getActiveBook() {
  return books.find((book) => book.id === activeBookId);
}

function chaptersFor(book) {
  return Array.isArray(book?.chapters) ? book.chapters : [];
}

function completedChapterCount(book) {
  return chaptersFor(book).filter((chapter) => typeof chapter?.text === "string" && chapter.text.trim()).length;
}

function renderLibrary() {
  const grid = $("#book-grid");
  grid.innerHTML = "";
  $("#project-count").textContent = `${books.length} ${books.length === 1 ? "книга" : books.length >= 2 && books.length <= 4 ? "книги" : "книг"}`;
  $("#empty-state").classList.toggle("hidden", books.length > 0);
  $("#library-controls").hidden = books.length === 0;
  const search = $("#library-search").value.trim().toLocaleLowerCase();
  const genre = $("#library-genre").value;
  const sort = $("#library-sort").value;
  const chapterTotal = books.reduce((sum, book) => sum + chaptersFor(book).length, 0);
  const writtenChapters = books.reduce((sum, book) => sum + completedChapterCount(book), 0);
  const totalWords = books.reduce((sum, book) => sum + chaptersFor(book)
    .reduce((chapterSum, chapter) => chapterSum + wordCount(chapter?.text || ""), 0), 0);
  $("#library-insights").hidden = books.length === 0;
  $("#insight-books").textContent = books.length.toLocaleString("ru-RU");
  $("#insight-chapters").textContent = `${writtenChapters} / ${chapterTotal}`;
  $("#insight-words").textContent = totalWords.toLocaleString("ru-RU");
  const genreImages = {
    "Романтика": "/assets/visuals/genre-romance.jpg",
    "Фэнтези": "/assets/visuals/genre-fantasy.jpg",
    "Мистика и хоррор": "/assets/visuals/genre-horror.jpg",
    "Детектив": "/assets/visuals/genre-detective.jpg",
    "Приключения": "/assets/visuals/genre-adventure.jpg",
    "Драма": "/assets/visuals/genre-drama.jpg"
  };
  const visibleBooks = books
    .filter((book) => {
      const matchesGenre = !genre || book.genre === genre;
      const searchable = `${book.title || ""} ${book.genre || ""} ${book.idea || ""}`.toLocaleLowerCase();
      return matchesGenre && (!search || searchable.includes(search));
    })
    .sort((a, b) => {
      if (sort === "title") return String(a.title || "").localeCompare(String(b.title || ""), "ru");
      if (sort === "progress") {
        const aChapters = chaptersFor(a);
        const bChapters = chaptersFor(b);
        const aProgress = completedChapterCount(a) / Math.max(1, aChapters.length);
        const bProgress = completedChapterCount(b) / Math.max(1, bChapters.length);
        return bProgress - aProgress || Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
      }
      return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    });
  $("#library-no-results").hidden = books.length === 0 || visibleBooks.length > 0;
  for (const book of visibleBooks) {
    const chapters = chaptersFor(book);
    const words = chapters.reduce((sum, chapter) => sum + wordCount(chapter?.text || ""), 0);
    const completed = completedChapterCount(book);
    const progress = chapters.length ? Math.round((completed / chapters.length) * 100) : 0;
    const format = book.format === "short_story" ? "short_story" : "novel";
    const formatLabel = format === "short_story" ? "Рассказ" : "Роман";
    const card = document.createElement("button");
    card.type = "button";
    const genreClass = {
      "Романтика": "genre-romance",
      "Фэнтези": "genre-fantasy",
      "Мистика и хоррор": "genre-horror",
      "Детектив": "genre-detective",
      "Приключения": "genre-adventure",
      "Драма": "genre-drama"
    }[book.genre] || "genre-other";
    card.className = `book-card ${genreClass}`;
    const coverImage = genreImages[book.genre] || "/assets/visuals/hero-library.jpg";
    const sectionName = format === "short_story" ? "частей" : "глав";
    const volumeLabel = `${words.toLocaleString("ru-RU")} слов`;
    card.innerHTML = `<img class="book-card-image" src="${coverImage}" alt="" loading="lazy"><span class="book-card-shade"></span><span class="card-genre">${escapeHtml(formatLabel)} · ${escapeHtml(book.genre)} · ${book.language === "en" ? "English" : "Русский"}</span><h3>${escapeHtml(book.title)}</h3><span class="card-meta">${completed} из ${chapters.length} ${sectionName} · ${volumeLabel}</span><span class="card-progress"><span>${progress}% готово</span><span class="card-progress-track" aria-hidden="true"><span style="width:${progress}%"></span></span></span><span class="book-card-open" aria-hidden="true">Открыть <b>↗</b></span>`;
    card.addEventListener("click", () => openBook(book.id));
    grid.append(card);
  }
}

function wordCount(text) {
  return (text.trim().match(/\S+/g) || []).length;
}

const FORMAT_DETAILS = {
  novel: {
    chapterLabel: "Количество глав",
    chapterOptions: [["4", "4 — короткая история"], ["6", "6 — повесть"], ["8", "8 — длинная повесть"], ["10", "10 — роман"], ["12", "12 — большой роман"], ["16", "16 — очень длинная история"]],
    lengthLabel: "Ориентир по объёму",
    lengthOptions: [["10000", "Около 10 000 слов"], ["20000", "Около 20 000 слов"], ["30000", "Около 30 000 слов"], ["50000", "Около 50 000 слов"]]
  },
  short_story: {
    chapterLabel: "Частей рассказа",
    chapterOptions: [["3", "3 — короткий рассказ"], ["4", "4 — рассказ с поворотом"]],
    lengthLabel: "Объём рассказа",
    lengthOptions: [["3000", "Около 3 000 слов"], ["5000", "Около 5 000 слов"], ["7000", "Около 7 000 слов"], ["10000", "Около 10 000 слов"]]
  }
};

function configureCreationFormat(format) {
  const selectedFormat = FORMAT_DETAILS[format] ? format : "novel";
  const config = FORMAT_DETAILS[selectedFormat];
  const select = (element, options, selected) => {
    element.replaceChildren(...options.map(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    }));
    if (selected) element.value = selected;
  };
  $("#book-format").value = selectedFormat;
  $("#book-chapters-label").textContent = config.chapterLabel;
  select($("#book-chapters"), config.chapterOptions, selectedFormat === "novel" ? "6" : "3");
  $("#book-words-label").textContent = config.lengthLabel;
  select($("#book-words"), config.lengthOptions, selectedFormat === "novel" ? "20000" : "5000");
}

function makeOutline(book) {
  const outlineNames = {
    novel: {
      en: ["A chance encounter", "The first complication", "A secret comes to light", "An unexpected choice", "The turning point", "A new beginning"],
      ru: ["Случайная встреча", "Первое осложнение", "Тайна становится явной", "Неожиданный выбор", "Переломный момент", "Новое начало"]
    },
    short_story: {
      en: ["The opening", "The turning point", "The resolution", "After the choice"],
      ru: ["Завязка", "Поворот", "Развязка", "Последний штрих"]
    }
  };
  const names = (outlineNames[book.format] || outlineNames.novel)[book.language === "en" ? "en" : "ru"];
  const total = book.chapterCount;
  return Array.from({ length: total }, (_, index) => {
    const progress = (index + 1) / total;
    const role = index === 0 ? (book.language === "en" ? "Introduce the protagonists and the situation." : "Знакомство с героями и исходной ситуацией.")
      : index === total - 1 ? (book.language === "en" ? "Resolve the central conflict and show what has changed." : "Разрешение главного конфликта и итог перемен.")
      : progress < .35 ? (book.language === "en" ? "Build the connection and introduce the first obstacle." : "Развитие отношений и первое препятствие.")
      : progress < .7 ? (book.language === "en" ? "Raise the stakes; let the characters make a consequential choice." : "Повышение ставок и важный выбор героев.")
      : (book.language === "en" ? "Bring the conflict to its climax and prepare the resolution." : "Кульминация конфликта и подготовка развязки.");
    return {
      id: uid(),
      title: names[Math.min(index, names.length - 1)] + (index >= names.length ? ` ${index + 1}` : ""),
      summary: `${role} ${book.idea.slice(0, 180)}${book.idea.length > 180 ? "…" : ""}`,
      text: "",
      note: ""
    };
  });
}

function createBook(form) {
  const data = new FormData(form);
  const idea = String(data.get("idea") || "").trim();
  if (!idea) return showToast("Опишите идею книги, чтобы продолжить.", true);
  const format = FORMAT_DETAILS[String(data.get("format"))] ? String(data.get("format")) : "novel";
  const chapterCount = Number(data.get("chapters"));
  const targetWords = Number(data.get("words"));
  if (!Number.isInteger(chapterCount) || chapterCount < 2 || !Number.isInteger(targetWords) || targetWords < 1) {
    return showToast("Проверьте количество глав и желаемый объём.", true);
  }
  if (targetWords / chapterCount > 3500) {
    return showToast("Для такого объёма добавьте главы: одна глава ограничена примерно 3 500 словами.", true);
  }
  const title = String(data.get("title") || "").trim() || (idea.split(/[.!?\n]/)[0].slice(0, 45) || "Новая история");
  const book = {
    id: uid(),
    title,
    author: String(data.get("author") || "").trim() || "Автор",
    format,
    idea,
    details: String(data.get("details") || "").trim(),
    characters: String(data.get("characters") || "").trim(),
    worldNotes: String(data.get("worldNotes") || "").trim(),
    genre: String(data.get("genre")),
    language: String(data.get("language")),
    chapterCount,
    targetWords,
    chapters: [],
    planApproved: false,
    planEdited: false,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  book.chapters = makeOutline(book);
  books.push(book);
  activeBookId = book.id;
  persist();
  renderPlan();
  setView("plan");
  $("#plan-source").textContent = "Черновой план-схема. Отредактируйте его или запросите план у ИИ.";
  void generateOutline(book);
}

async function generateOutline(book) {
  const button = $("#regenerate-plan");
  if (button) {
    button.disabled = true;
    button.textContent = "Составляем план…";
  }
  try {
    const result = await apiGenerate("outline", book);
    if (!Array.isArray(result.chapters) || result.chapters.length < 2) throw new Error("Сервис вернул некорректный план.");
    if (book.planEdited || book.planApproved) return;
    book.chapters = result.chapters.slice(0, 16).map((chapter) => ({
      id: uid(), title: String(chapter.title || "").slice(0, 120),
      summary: String(chapter.summary || "").slice(0, 1200), text: "", note: ""
    }));
    book.updatedAt = Date.now();
    persist();
    if (activeBookId === book.id && $("#plan-view").classList.contains("active")) {
      renderPlan();
      $("#plan-source").textContent = "План предложен ИИ — проверьте и отредактируйте перед утверждением.";
      showToast("План готов. Проверьте главы перед утверждением.");
    }
  } catch (error) {
    $("#plan-source").textContent = "Используется черновой план-схема — можно редактировать вручную.";
    if (!error.message.startsWith("ИИ-генератор не настроен.")) showToast(error.message, true);
  } finally {
    if (button) {
      button.disabled = false;
      button.innerHTML = "↻ Предложить новый план";
    }
  }
}

async function apiGenerate(kind, book, chapter) {
  const chapterIndex = chapter ? book.chapters.findIndex((item) => item.id === chapter.id) : -1;
  const previousSummaries = chapterIndex > 0
    ? book.chapters.slice(Math.max(0, chapterIndex - 8), chapterIndex).map((item) =>
      `${item.title}: ${(item.text || item.summary || "").slice(0, 500)}`)
    : [];
  const compactBook = {
    title: book.title,
    format: book.format === "short_story" ? "short_story" : "novel",
    idea: book.idea,
    details: book.details,
    characters: book.characters,
    worldNotes: book.worldNotes,
    genre: book.genre,
    language: book.language,
    chapterCount: book.chapterCount,
    targetWords: book.targetWords
  };
  const headers = { "Content-Type": "application/json" };
  const accessToken = await getAccessToken();
  if (accessToken) headers.Authorization = "Bearer " + accessToken;
  const response = await fetch("/api/generate", {
    method: "POST",
    headers,
    body: JSON.stringify({
      kind,
      book: compactBook,
      chapter: chapter ? { title: chapter.title, summary: chapter.summary, note: chapter.note } : undefined,
      previousSummaries
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Ошибка генератора (${response.status}).`);
  return data;
}

async function getAccessToken() {
  if (!cloudClient) return null;
  const { data, error } = await cloudClient.auth.getSession();
  if (error) throw new Error(`Не удалось проверить сессию: ${error.message}`);
  cloudSession = data.session;
  if (!cloudSession) throw new Error("Сессия истекла — войдите в аккаунт снова.");
  return cloudSession.access_token;
}

function renderPlan() {
  const book = getActiveBook();
  if (!book) return;
  $("#plan-list").innerHTML = "";
  book.chapters.forEach((chapter, index) => {
    const item = document.createElement("div");
    item.className = "plan-item";
    item.innerHTML = `<div class="plan-number">${String(index + 1).padStart(2, "0")}</div><div><input maxlength="120" aria-label="Название главы ${index + 1}" value="${escapeHtml(chapter.title)}"><textarea maxlength="1200" aria-label="Описание главы ${index + 1}">${escapeHtml(chapter.summary)}</textarea></div>`;
    const [titleInput, summaryInput] = item.querySelectorAll("input, textarea");
    titleInput.addEventListener("input", () => { chapter.title = titleInput.value; book.planEdited = true; persist(); });
    summaryInput.addEventListener("input", () => { chapter.summary = summaryInput.value; book.planEdited = true; persist(); });
    $("#plan-list").append(item);
  });
}

function openBook(id) {
  activeBookId = id;
  renderBook();
  setView("book");
}

function renderBook() {
  const book = getActiveBook();
  if (!book) return;
  const format = book.format === "short_story" ? "short_story" : "novel";
  const formatName = format === "short_story" ? "РАССКАЗ" : "РОМАН";
  const sectionName = format === "short_story" ? "частей" : "глав";
  $("#book-heading").textContent = book.title;
  $("#book-heading").setAttribute("title", `Автор: ${book.author || "Автор"}`);
  $("#book-meta").textContent = `${formatName} · ${String(book.genre || "Другое").toUpperCase()} · ${book.language === "en" ? "ENGLISH" : "РУССКИЙ"} · ${book.planApproved ? "ПЛАН УТВЕРЖДЁН" : "ЧЕРНОВИК ПЛАНА"}`;
  $("#book-idea-preview").textContent = book.idea;
  $("#book-characters-edit").value = book.characters || "";
  $("#book-world-edit").value = book.worldNotes || "";
  const done = book.chapters.filter((chapter) => chapter.text?.trim()).length;
  const words = book.chapters.reduce((sum, chapter) => sum + wordCount(chapter.text || ""), 0);
  $("#book-progress-label").textContent = `${done} из ${book.chapters.length} ${sectionName} готовы`;
  $("#book-word-count").textContent = `${words.toLocaleString("ru-RU")} слов`;
  $("#book-progress-bar").style.width = `${book.chapters.length ? done / book.chapters.length * 100 : 0}%`;
  $("#chapter-list").innerHTML = "";
  book.chapters.forEach((chapter, index) => {
    const row = document.createElement("div");
    row.className = "chapter-row";
    row.innerHTML = `<div><h3>${String(index + 1).padStart(2, "0")}. ${escapeHtml(chapter.title || "Без названия")}</h3><p>${escapeHtml(chapter.summary || "Добавьте краткое содержание в плане.")}</p></div><div><span class="chapter-status ${chapter.text?.trim() ? "done" : ""}">${chapter.text?.trim() ? `${wordCount(chapter.text)} слов` : "Не написана"}</span><span class="chapter-arrow">→</span></div>`;
    row.addEventListener("click", () => openEditor(chapter.id));
    $("#chapter-list").append(row);
  });
}

function saveBookNotes() {
  const book = getActiveBook();
  if (!book) return;
  book.characters = $("#book-characters-edit").value;
  book.worldNotes = $("#book-world-edit").value;
  book.updatedAt = Date.now();
  persist();
  $("#book-notes-status").textContent = "Заметки сохранены автоматически и учитываются при генерации.";
}

function openEditor(chapterId) {
  activeChapterId = chapterId;
  const book = getActiveBook();
  const chapter = book?.chapters.find((item) => item.id === chapterId);
  if (!chapter) return;
  const sectionName = book.format === "short_story" ? "ЧАСТЬ" : "ГЛАВА";
  $("#editor-chapter-label").textContent = `${sectionName} ${book.chapters.indexOf(chapter) + 1} ИЗ ${book.chapters.length}`;
  $("#editor-title").value = chapter.title;
  $("#chapter-text").value = chapter.text;
  $("#chapter-note").value = chapter.note || "";
  $("#editor-summary").textContent = chapter.summary || "Пока нет описания главы.";
  $("#chapter-text").placeholder = "Текст истории появится здесь — его можно сразу редактировать.";
  renderChapterVersions(chapter);
  updateEditorCount();
  setView("editor");
}

function renderChapterVersions(chapter) {
  const select = $("#chapter-version-select");
  select.replaceChildren();
  const versions = Array.isArray(chapter.versions) ? chapter.versions : [];
  if (!versions.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "Пока нет сохранённых версий";
    select.append(option);
  } else {
    for (const version of [...versions].reverse()) {
      const option = document.createElement("option");
      option.value = version.id;
      option.textContent = `${new Date(version.createdAt).toLocaleString("ru-RU")} · ${version.label}`;
      select.append(option);
    }
  }
  $("#restore-version").disabled = !versions.length;
}

function saveChapterVersion(chapter, label) {
  const text = chapter.text || "";
  if (!text.trim()) return false;
  chapter.versions = Array.isArray(chapter.versions) ? chapter.versions : [];
  const latest = chapter.versions[chapter.versions.length - 1];
  if (latest?.text === text && latest?.title === chapter.title) return false;
  chapter.versions.push({
    id: uid(),
    title: chapter.title || "Без названия",
    text,
    label,
    createdAt: Date.now()
  });
  chapter.versions = chapter.versions.slice(-5);
  return true;
}

function restoreChapterVersion() {
  const book = getActiveBook();
  const chapter = book?.chapters.find((item) => item.id === activeChapterId);
  const version = chapter?.versions?.find((item) => item.id === $("#chapter-version-select").value);
  if (!chapter || !version) return showToast("Выберите сохранённую версию главы.", true);
  if (!window.confirm("Восстановить эту версию? Текущий текст будет заменён.")) return;
  saveChapterVersion(chapter, "Перед восстановлением");
  $("#editor-title").value = version.title;
  $("#chapter-text").value = version.text;
  saveChapter(false);
  renderChapterVersions(chapter);
  showToast("Сохранённая версия восстановлена.");
}

function saveChapter(showMessage = true) {
  const book = getActiveBook();
  const chapter = book?.chapters.find((item) => item.id === activeChapterId);
  if (!chapter) return;
  chapter.title = $("#editor-title").value.trim() || "Без названия";
  chapter.text = $("#chapter-text").value;
  chapter.note = $("#chapter-note").value;
  book.updatedAt = Date.now();
  persist();
  updateEditorCount();
  $("#save-status").textContent = `Сохранено в ${new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
  if (showMessage) showToast("Глава сохранена.");
}

function updateEditorCount() {
  $("#editor-word-count").textContent = `${wordCount($("#chapter-text").value).toLocaleString("ru-RU")} слов`;
}

async function generateAllChapters() {
  const book = getActiveBook();
  if (!book) return;
  const unwritten = book.chapters.filter((chapter) => !chapter.text?.trim());
  if (!unwritten.length) {
    showToast("Во всех главах уже есть текст.");
    return;
  }
  if (!window.confirm(`Написать ${unwritten.length} незаполненных глав подряд? Пожалуйста, оставьте страницу открытой.`)) return;

  const button = $("#generate-all");
  const status = $("#book-generation-status");
  button.disabled = true;
  status.hidden = false;
  try {
    for (let index = 0; index < unwritten.length; index += 1) {
      const chapter = unwritten[index];
      $("#book-generation-status-text").textContent =
        `Пишем главу ${index + 1} из ${unwritten.length}: ${chapter.title}`;
      const result = await apiGenerate("chapter", book, chapter);
      if (!result.text?.trim()) throw new Error(`Генератор вернул пустой текст для главы «${chapter.title}».`);
      chapter.text = result.text.trim();
      chapter.updatedAt = Date.now();
      persist();
      renderBook();
    }
    $("#book-generation-status-text").textContent = "Все незаполненные главы готовы.";
    showToast("Все незаполненные главы готовы.");
  } catch (error) {
    $("#book-generation-status-text").textContent = "Генерация остановлена.";
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    setTimeout(() => { status.hidden = true; }, 3000);
  }
}

async function writeChapter() {
  saveChapter(false);
  const book = getActiveBook();
  const chapter = book?.chapters.find((item) => item.id === activeChapterId);
  if (!book || !chapter) return;
  const button = $("#regenerate-chapter");
  if (chapter.text.trim() && !window.confirm("Заменить текущий текст главы новой версией? Сначала сохраните копию, если она нужна.")) return;
  if (saveChapterVersion(chapter, "Перед перегенерацией")) {
    persist();
    renderChapterVersions(chapter);
  }
  button.disabled = true;
  button.textContent = "Пишем главу…";
  $("#chapter-text").setAttribute("aria-busy", "true");
  $("#generation-status").hidden = false;
  $("#generation-status-text").textContent = "ИИ пишет главу и проверяет сюжетные детали…";
  try {
    const result = await apiGenerate("chapter", book, chapter);
    if (!result.text?.trim()) throw new Error("Генератор вернул пустой текст.");
    $("#chapter-text").value = result.text.trim();
    saveChapter(false);
    $("#generation-status-text").textContent = "Глава готова и сохранена.";
    showToast("Новая версия главы готова и сохранена.");
  } catch (error) {
    $("#generation-status-text").textContent = "Не удалось создать главу.";
    showToast(error.message, true);
  } finally {
    $("#chapter-text").setAttribute("aria-busy", "false");
    button.disabled = false;
    button.innerHTML = "↻ Перегенерировать";
    setTimeout(() => { $("#generation-status").hidden = true; }, 2200);
  }
}

function downloadText() {
  const book = getActiveBook();
  if (!book) return;
  const sectionName = book.format === "short_story" ? "Часть" : "Глава";
  const contents = book.chapters.map((chapter, index) => `${sectionName} ${index + 1}. ${chapter.title}\n\n${chapter.text || "[Глава ещё не написана]"}`).join("\n\n");
  downloadBlob(`${book.title}\n\n${book.idea}\n\n${contents}`, `${safeFilename(book.title)}.txt`, "text/plain;charset=utf-8");
}

function exportBackup() {
  const backup = {
    app: "Litera",
    version: 1,
    exportedAt: new Date().toISOString(),
    books
  };
  downloadBlob(JSON.stringify(backup, null, 2), "litera-backup.json", "application/json;charset=utf-8");
  showToast("Скачан JSON без шифрования — храните файл в надёжном месте.");
}

function normalizeImportedBook(book) {
  if (!book || typeof book !== "object" || Array.isArray(book)) throw new Error("В резервной копии найдена некорректная книга.");
  const text = (value, limit, field, fallback = "") => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "string" || value.length > limit) throw new Error(`Некорректное поле «${field}» в резервной копии.`);
    return value;
  };
  const id = text(book.id, 120, "id");
  const title = text(book.title, 100, "title");
  const format = book.format || "novel";
  const timestamp = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 && number < 8.64e15 ? number : Date.now();
  };
  if (!id.trim() || !title.trim() || !["novel", "short_story"].includes(format)) throw new Error("В резервной копии есть книга с неподдерживаемым форматом или без названия.");
  if (!Array.isArray(book.chapters) || book.chapters.length > 16) throw new Error(`В книге «${title}» должно быть не более 16 глав.`);
  const chapters = book.chapters.map((chapter) => {
    if (!chapter || typeof chapter !== "object" || Array.isArray(chapter)) throw new Error(`В книге «${title}» найдена некорректная глава.`);
    const versions = Array.isArray(chapter.versions) ? chapter.versions : [];
    if (versions.length > 5) throw new Error(`В главе книги «${title}» слишком много версий.`);
    return {
      id: text(chapter.id, 120, "chapter.id") || uid(),
      title: text(chapter.title, 120, "chapter.title", "Без названия"),
      summary: text(chapter.summary, 1200, "chapter.summary"),
      text: text(chapter.text, 200000, "chapter.text"),
      note: text(chapter.note, 2000, "chapter.note"),
      updatedAt: timestamp(chapter.updatedAt),
      versions: versions.map((version) => ({
        id: text(version?.id, 120, "version.id") || uid(),
        title: text(version?.title, 120, "version.title", "Без названия"),
        text: text(version?.text, 200000, "version.text"),
        label: text(version?.label, 80, "version.label", "Снимок"),
        createdAt: timestamp(version?.createdAt)
      }))
    };
  });
  const chapterCount = Number(book.chapterCount);
  const targetWords = Number(book.targetWords);
  if (!Number.isInteger(chapterCount) || chapterCount < 2 || chapterCount > 16 ||
      !Number.isInteger(targetWords) || targetWords < 1 || targetWords > 100000) {
    throw new Error(`Некорректный объём книги «${title}».`);
  }
  return {
    id,
    title,
    author: text(book.author, 120, "author", "Автор"),
    format,
    idea: text(book.idea, 5000, "idea"),
    details: text(book.details, 3000, "details"),
    characters: text(book.characters, 4000, "characters"),
    worldNotes: text(book.worldNotes, 3000, "worldNotes"),
    genre: text(book.genre, 80, "genre", "Другое"),
    language: ["ru", "en"].includes(book.language) ? book.language : "ru",
    chapterCount,
    targetWords,
    chapters,
    planApproved: Boolean(book.planApproved),
    planEdited: Boolean(book.planEdited),
    createdAt: timestamp(book.createdAt),
    updatedAt: timestamp(book.updatedAt)
  };
}

async function importBackup(file) {
  if (!file) return;
  if (file.size > 5_000_000) {
    showToast("Файл резервной копии больше 5 МБ.", true);
    return;
  }
  try {
    const backup = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
    if (backup?.app !== "Litera" || backup.version !== 1 || !Array.isArray(backup.books) || backup.books.length > 200) {
      throw new Error("Формат резервной копии не поддерживается.");
    }
    const importedBooks = backup.books.map(normalizeImportedBook);
    if (!window.confirm(`Импортировать ${importedBooks.length} книг? Книги с совпадающими ID будут заменены.`)) return;
    const byId = new Map(books.map((book) => [book.id, book]));
    for (const book of importedBooks) byId.set(book.id, book);
    const nextBooks = [...byId.values()];
    clearTimeout(cloudSaveTimer);
    if (cloudClient && cloudSession && cloudUserId && importedBooks.length) {
      const rows = nextBooks.map((book) => ({
        id: book.id,
        owner: cloudUserId,
        book,
        updated_at: new Date(book.updatedAt || Date.now()).toISOString()
      }));
      const { error } = await cloudClient.from("books").upsert(rows);
      if (error) throw new Error(`Не удалось импортировать книги в Supabase: ${error.message}`);
    }
    books = nextBooks;
    try {
      localStorage.setItem(storageKey, JSON.stringify(books));
    } catch (error) {
      renderLibrary();
      showToast(cloudClient
        ? `Книги импортированы в Supabase, но локальный кеш не сохранился: ${error.message}`
        : "Импорт не сохранён: в браузере закончилось место.", true);
      return;
    }
    renderLibrary();
    showToast(`Импортировано книг: ${importedBooks.length}.`);
  } catch (error) {
    showToast(error.message || "Не удалось прочитать резервную копию.", true);
  }
}

function safeFilename(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, "-").trim().slice(0, 80) || "book";
}

function downloadBlob(content, filename, type) {
  const blob = new Blob(["\ufeff", content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadPdf() {
  const book = getActiveBook();
  if (!book) return;
  if (!book.chapters.some((chapter) => chapter.text?.trim())) {
    showToast("Сначала напишите хотя бы одну главу.", true);
    return;
  }
  const button = $("#download-book");
  button.disabled = true;
  button.textContent = "Создаём PDF…";
  try {
    const headers = { "Content-Type": "application/json" };
    const accessToken = await getAccessToken();
    if (accessToken) headers.Authorization = "Bearer " + accessToken;
    const response = await fetch("/api/export/pdf", {
      method: "POST",
      headers,
      body: JSON.stringify({ book })
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || `Не удалось создать PDF (${response.status}).`);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${safeFilename(book.title)}.pdf`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("PDF готов и скачивается.");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Скачать PDF";
  }
}

async function signIn(email, password, createAccount = false) {
  if (!cloudClient) return showToast("Supabase не настроен для этого сайта.", true);
  const method = createAccount ? "signUp" : "signInWithPassword";
  const { data, error } = await cloudClient.auth[method]({ email, password });
  if (error) return showToast(error.message, true);
  if (createAccount && !data.session) {
    $("#auth-note").textContent = "Аккаунт создан. Подтвердите адрес по письму, затем войдите.";
  } else {
    showToast(createAccount ? "Аккаунт создан." : "Вы вошли.");
  }
}

async function handleCloudSession(session) {
  cloudSession = session;
  const userId = session?.user?.id || null;
  if (!userId) {
    clearTimeout(cloudSaveTimer);
    cloudUserId = null;
    activeBookId = null;
    activeChapterId = null;
    books = [];
    storageKey = STORAGE_KEY;
    $("#sign-out").hidden = true;
    $("#storage-status").textContent = cloudEnabled ? "Войдите для доступа к библиотеке." : "Книги хранятся в этом браузере.";
    renderLibrary();
    if (cloudEnabled) setView("auth", "Вход");
    else setView("library");
    return;
  }
  if (cloudUserId === userId && $("#auth-view").classList.contains("active") === false) return;
  if (cloudUserId !== userId) {
    clearTimeout(cloudSaveTimer);
    activeBookId = null;
    activeChapterId = null;
  }
  cloudUserId = userId;
  storageKey = `${STORAGE_KEY}.${userId}`;
  $("#sign-out").hidden = false;
  $("#storage-status").textContent = "Загружаем библиотеку Supabase…";
  setView("library");
  const { data, error } = await cloudClient.from("books").select("book").order("updated_at", { ascending: false });
  if (error) {
    books = [];
    renderLibrary();
    $("#storage-status").textContent = "Ошибка подключения к Supabase.";
    showToast(`Не удалось загрузить книги из Supabase: ${error.message}`, true);
    return;
  }
  books = (data || []).map((row) => row.book).filter((book) => book && typeof book === "object");
  try {
    localStorage.setItem(storageKey, JSON.stringify(books));
  } catch {
    showToast("Книги загружены из Supabase, но локальный кеш не сохранился.", true);
  }
  $("#storage-status").textContent = `Библиотека Supabase · ${session.user.email || "аккаунт"}`;
  renderLibrary();
}

async function deleteCloudBook(bookId) {
  if (!cloudClient || !cloudUserId) return true;
  try {
    const { error } = await cloudClient.from("books").delete().eq("id", bookId);
    if (error) throw error;
    return true;
  } catch (error) {
    showToast(`Не удалось удалить книгу из Supabase: ${error.message || error}`, true);
    return false;
  }
}

function bindEvents() {
  const showCreate = (genre) => {
    $("#brief-form").reset();
    configureCreationFormat("novel");
    if (genre) $("#book-genre").value = genre;
    setView("create");
  };
  $("#nav-library").addEventListener("click", () => { renderLibrary(); setView("library"); });
  $("#nav-create").addEventListener("click", showCreate);
  $("#top-create").addEventListener("click", showCreate);
  $("#empty-create").addEventListener("click", showCreate);
  $("#empty-start").addEventListener("click", showCreate);
  $("#hero-create").addEventListener("click", () => showCreate());
  $("#book-format").addEventListener("change", (event) => configureCreationFormat(event.target.value));
  document.querySelectorAll(".genre-tile").forEach((tile) => {
    tile.addEventListener("click", () => showCreate(tile.dataset.genre));
  });
  $("#library-search").addEventListener("input", renderLibrary);
  $("#library-genre").addEventListener("change", renderLibrary);
  $("#library-sort").addEventListener("change", renderLibrary);
  $("#back-library").addEventListener("click", () => { renderLibrary(); setView("library"); });
  $("#book-back").addEventListener("click", () => { renderLibrary(); setView("library"); });
  $("#book-characters-edit").addEventListener("input", saveBookNotes);
  $("#book-world-edit").addEventListener("input", saveBookNotes);
  $("#plan-back").addEventListener("click", () => { renderBook(); setView("book"); });
  $("#cancel-plan").addEventListener("click", () => { renderBook(); setView("book"); });
  $("#editor-back").addEventListener("click", () => { saveChapter(false); renderBook(); setView("book"); });
  $("#brief-form").addEventListener("submit", (event) => { event.preventDefault(); createBook(event.currentTarget); });
  $("#export-backup").addEventListener("click", exportBackup);
  $("#import-backup").addEventListener("click", () => $("#backup-file").click());
  $("#backup-file").addEventListener("change", (event) => {
    void importBackup(event.target.files[0]);
    event.target.value = "";
  });
  $("#auth-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void signIn($("#auth-email").value.trim(), $("#auth-password").value);
  });
  $("#sign-up").addEventListener("click", () => {
    if (!$("#auth-form").reportValidity()) return;
    void signIn($("#auth-email").value.trim(), $("#auth-password").value, true);
  });
  $("#forgot-password").addEventListener("click", () => {
    $("#recovery-email").value = $("#auth-email").value.trim();
    $("#auth-form").hidden = true;
    $("#recovery-request-form").hidden = false;
    $("#auth-note").textContent = "";
  });
  $("#recovery-cancel").addEventListener("click", () => {
    $("#recovery-request-form").hidden = true;
    $("#auth-form").hidden = false;
    $("#auth-note").textContent = "";
  });
  $("#recovery-request-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!cloudClient) return showToast("Supabase не настроен для этого сайта.", true);
    try {
      const email = $("#recovery-email").value.trim();
      const { error } = await cloudClient.auth.resetPasswordForEmail(email, {
        redirectTo: window.location.origin
      });
      if (error) throw error;
      $("#auth-note").textContent = "Если аккаунт с таким адресом существует, на почту отправлена ссылка для сброса пароля.";
      showToast("Проверьте почту и откройте ссылку для сброса пароля.");
    } catch (error) {
      showToast(`Не удалось отправить ссылку: ${error.message || error}`, true);
    }
  });
  $("#recovery-update-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = $("#new-password").value;
    if (password !== $("#confirm-password").value) {
      $("#confirm-password").setCustomValidity("Пароли не совпадают.");
      $("#confirm-password").reportValidity();
      return;
    }
    $("#confirm-password").setCustomValidity("");
    try {
      const { error } = await cloudClient.auth.updateUser({ password });
      if (error) throw error;
    } catch (error) {
      showToast(`Не удалось обновить пароль: ${error.message || error}`, true);
      return;
    }
    passwordRecoveryMode = false;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    $("#recovery-update-form").hidden = true;
    $("#auth-note").textContent = "";
    const { data, error: sessionError } = await cloudClient.auth.getSession();
    if (sessionError) {
      showToast(`Пароль обновлён, но не удалось открыть библиотеку: ${sessionError.message}`, true);
      return;
    }
    await handleCloudSession(data.session);
    showToast("Пароль обновлён.");
  });
  $("#sign-out").addEventListener("click", async () => {
    if (!cloudClient) return;
    const { error } = await cloudClient.auth.signOut();
    if (error) showToast(`Не удалось выйти: ${error.message}`, true);
  });
  $("#approve-plan").addEventListener("click", () => {
    const book = getActiveBook();
    if (!book) return;
    if (book.chapters.some((chapter) => !chapter.title.trim())) return showToast("У каждой главы должно быть название.", true);
    book.planApproved = true;
    book.updatedAt = Date.now();
    persist();
    renderBook();
    setView("book");
    showToast("План утверждён. Откройте главу, чтобы написать её.");
  });
  $("#edit-plan").addEventListener("click", () => { renderPlan(); setView("plan"); });
  $("#regenerate-plan").addEventListener("click", () => {
    const book = getActiveBook();
    if (!book) return;
    if (!window.confirm("Заменить план? Тексты уже написанных глав останутся сохранены, но могут не соответствовать новому плану.")) return;
    book.chapters = makeOutline(book);
    book.planApproved = false;
    persist();
    renderPlan();
    $("#plan-source").textContent = "Запрашиваем новый план у ИИ…";
    void generateOutline(book);
  });
  $("#save-chapter").addEventListener("click", () => saveChapter());
  $("#save-version").addEventListener("click", () => {
    saveChapter(false);
    const book = getActiveBook();
    const chapter = book?.chapters.find((item) => item.id === activeChapterId);
    if (!chapter) return;
    if (!saveChapterVersion(chapter, "Снимок автора")) return showToast("Добавьте текст или сохраните отличающуюся версию главы.", true);
    persist();
    renderChapterVersions(chapter);
    showToast("Снимок главы сохранён.");
  });
  $("#restore-version").addEventListener("click", restoreChapterVersion);
  $("#chapter-text").addEventListener("input", () => { updateEditorCount(); saveChapter(false); });
  $("#editor-title").addEventListener("input", () => saveChapter(false));
  $("#chapter-note").addEventListener("input", () => saveChapter(false));
  $("#regenerate-chapter").addEventListener("click", writeChapter);
  $("#generate-all").addEventListener("click", generateAllChapters);
  $("#download-book").addEventListener("click", downloadPdf);
  $("#export-text").addEventListener("click", downloadText);
  $("#delete-book").addEventListener("click", () => { $("#confirm-modal").hidden = false; });
  $("#cancel-delete").addEventListener("click", () => { $("#confirm-modal").hidden = true; });
  $("#confirm-modal").addEventListener("click", (event) => { if (event.target === $("#confirm-modal")) $("#confirm-modal").hidden = true; });
  $("#confirm-delete").addEventListener("click", async () => {
    const deletedBookId = activeBookId;
    clearTimeout(cloudSaveTimer);
    if (!(await deleteCloudBook(deletedBookId))) return;
    books = books.filter((book) => book.id !== deletedBookId);
    activeBookId = null;
    persist();
    $("#confirm-modal").hidden = true;
    renderLibrary();
    setView("library");
    showToast("Книга удалена.");
  });
}

async function initializeApp() {
  try {
    const response = await fetch("/api/config");
    if (!response.ok) throw new Error(`Ошибка конфигурации сайта (${response.status}).`);
    const config = await response.json();
    $("#api-dot").classList.toggle("ready", Boolean(config.providerConfigured));
    $("#api-dot").classList.toggle("offline", !config.providerConfigured);
    $("#api-status").textContent = config.providerConfigured
      ? `LLM: ${config.provider}`
      : `${config.provider}: проверьте настройки`;
    if (config.providerError) showToast(config.providerError, true);

    cloudEnabled = Boolean(config.supabaseUrl || config.supabaseAnonKey);
    if (cloudEnabled) {
      if (!config.supabaseUrl || !config.supabaseAnonKey) {
        $("#auth-note").textContent = "Supabase настроен не полностью: задайте URL проекта и anon key.";
        $("#storage-status").textContent = "Ошибка конфигурации Supabase.";
        setView("auth", "Вход");
        return;
      }
      if (!window.supabase?.createClient) {
        $("#auth-note").textContent = "Не загрузилась библиотека Supabase JS. Проверьте подключение к интернету.";
        setView("auth", "Вход");
        return;
      }
      cloudClient = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey);
      cloudClient.auth.onAuthStateChange((event, session) => {
        if (event === "PASSWORD_RECOVERY") {
          passwordRecoveryMode = true;
          $("#auth-form").hidden = true;
          $("#recovery-request-form").hidden = true;
          $("#recovery-update-form").hidden = false;
          $("#auth-note").textContent = "";
          setView("auth", "Новый пароль");
        }
        setTimeout(() => {
          if (passwordRecoveryMode) return;
          void handleCloudSession(session);
        }, 0);
      });
      const { data, error } = await cloudClient.auth.getSession();
      if (error) throw new Error(`Supabase Auth: ${error.message}`);
      if (passwordRecoveryMode) {
        $("#auth-form").hidden = true;
        $("#recovery-request-form").hidden = true;
        $("#recovery-update-form").hidden = false;
        $("#auth-note").textContent = "";
        setView("auth", "Новый пароль");
      } else {
        await handleCloudSession(data.session);
      }
    } else {
      cloudEnabled = false;
      storageKey = STORAGE_KEY;
      books = loadBooks();
      $("#storage-status").textContent = "Книги хранятся в этом браузере.";
      $("#sign-out").hidden = true;
      renderLibrary();
      setView("library");
    }
  } catch (error) {
    $("#api-dot").classList.add("offline");
    $("#api-status").textContent = "Сервер не запущен";
    $("#storage-status").textContent = "Не удалось подключиться к серверу.";
    showToast(error.message || "Не удалось загрузить конфигурацию сайта.", true);
  }
}

bindEvents();
renderLibrary();
void initializeApp();
