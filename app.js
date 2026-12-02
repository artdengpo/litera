const STORAGE_KEY = "litera.books.v1";
const DAILY_WRITING_GOAL_KEY = "litera.daily-writing-goal.v1";
const DEFAULT_DAILY_WRITING_GOAL = 500;
const MIN_DAILY_WRITING_GOAL = 100;
const MAX_DAILY_WRITING_GOAL = 10000;
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const VERSION_SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;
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
let accountDeletionEnabled = false;
let initializationInProgress = false;
let storageKey = STORAGE_KEY;
let dailyWritingState = null;
let dailyWritingStateKey = null;
let speechGeneration = 0;
let cloudSaveTimer;
let cloudRetryTimer;
let versionSnapshotTimer;
let cloudRetryDelay = 5000;
const pendingCloudBooks = new Map();
const cloudBookVersions = new Map();
const cloudConflicts = new Map();
let passwordRecoveryMode = new URLSearchParams(window.location.hash.slice(1)).get("type") === "recovery";
const sharedBookToken = new URLSearchParams(window.location.hash.slice(1)).get("share");
let sharedFontSize = 16;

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
      cloudSaveTimer = setTimeout(() => { void saveCloudBook(book); }, 700);
    }
  }
  return true;
}

async function saveCloudBook(book) {
  if (!cloudClient || !cloudSession || !cloudUserId) return true;
  const ownerId = cloudUserId;
  const pendingKey = `${ownerId}:${book.id}`;
  if (cloudConflicts.has(book.id)) return false;
  pendingCloudBooks.set(pendingKey, { ownerId, book });
  try {
    const updatedAt = new Date().toISOString();
    const baseVersion = cloudBookVersions.get(book.id);
    let result;
    if (baseVersion) {
      result = await cloudClient.from("books")
        .update({ book, updated_at: updatedAt })
        .eq("id", book.id)
        .eq("owner", ownerId)
        .eq("updated_at", baseVersion)
        .select("updated_at")
        .maybeSingle();
    } else {
      result = await cloudClient.from("books")
        .insert({ id: book.id, owner: ownerId, book, updated_at: updatedAt })
        .select("updated_at")
        .single();
    }
    if (result.error) {
      if (result.error.code === "23505" && !baseVersion) {
        await loadCloudConflict(book, ownerId);
        return false;
      }
      throw result.error;
    }
    if (!result.data) {
      await loadCloudConflict(book, ownerId);
      return false;
    }
    cloudBookVersions.set(book.id, result.data.updated_at);
    pendingCloudBooks.delete(pendingKey);
    cloudConflicts.delete(book.id);
    $("#save-conflict-actions").hidden = true;
    cloudRetryDelay = 5000;
    if (activeBookId === book.id && $("#editor-view").classList.contains("active")) {
      $("#save-status").textContent = `Сохранено в облако · ${new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
    }
    return true;
  } catch (error) {
    console.error("Could not save book to Supabase.", error);
    if (activeBookId === book.id && $("#editor-view").classList.contains("active")) {
      $("#save-status").textContent = "Сохранено на устройстве · ждём подключения к облаку";
    }
    scheduleCloudRetry();
    showToast("Не удалось синхронизировать книгу. Она сохранена в этом браузере.", true);
    return false;
  }
}

async function loadCloudConflict(book, ownerId) {
  const { data, error } = await cloudClient.from("books")
    .select("book,updated_at")
    .eq("id", book.id)
    .eq("owner", ownerId)
    .maybeSingle();
  if (error) {
    console.error("Could not load the latest version of a conflicting book.", error);
    showToast("Не удалось проверить версию книги в облаке. Локальная копия сохранена.", true);
    return;
  }
  cloudConflicts.set(book.id, {
    remoteBook: data?.book || null,
    remoteVersion: data?.updated_at || null
  });
  if (activeBookId === book.id) {
    $("#save-status").textContent = "Книга изменена в другой вкладке. Выберите версию.";
    $("#save-conflict-actions").hidden = false;
  } else {
    showToast("Книга изменена в другой вкладке. Откройте редактор, чтобы выбрать версию.", true);
  }
}

function resolveCloudConflict(useRemote) {
  const book = getActiveBook();
  const conflict = book && cloudConflicts.get(book.id);
  if (!book || !conflict) return;
  const pendingKey = `${cloudUserId}:${book.id}`;
  if (useRemote) {
    if (!conflict.remoteBook) {
      showToast("В облаке больше нет этой книги. Можно оставить локальную копию.", true);
      return;
    }
    const index = books.findIndex((item) => item.id === book.id);
    books[index] = conflict.remoteBook;
    cloudBookVersions.set(book.id, conflict.remoteVersion);
    pendingCloudBooks.delete(pendingKey);
    cloudConflicts.delete(book.id);
    try { localStorage.setItem(storageKey, JSON.stringify(books)); }
    catch { showToast("Не удалось обновить локальный кеш книги.", true); }
    $("#save-conflict-actions").hidden = true;
    openEditor(activeChapterId);
    showToast("Загружена версия из облака.");
    return;
  }
  cloudBookVersions.set(book.id, conflict.remoteVersion);
  cloudConflicts.delete(book.id);
  $("#save-conflict-actions").hidden = true;
  void saveCloudBook(book);
}

function scheduleCloudRetry() {
  if (!cloudClient || !cloudUserId || !pendingCloudBooks.size) return;
  clearTimeout(cloudRetryTimer);
  cloudRetryTimer = setTimeout(() => { void syncPendingCloudBooks(); }, cloudRetryDelay);
  cloudRetryDelay = Math.min(cloudRetryDelay * 2, 60_000);
}

async function syncPendingCloudBooks() {
  if (!navigator.onLine || !cloudUserId) return;
  clearTimeout(cloudRetryTimer);
  const pending = [...pendingCloudBooks.values()].filter((entry) => entry.ownerId === cloudUserId);
  for (const entry of pending) await saveCloudBook(entry.book);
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
  if (name !== "editor") stopChapterSpeech(false);
  if (name !== "editor") {
    clearTimeout(versionSnapshotTimer);
    versionSnapshotTimer = null;
  }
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
  const activeBooks = books.filter((book) => !book.deletedAt);
  const trashedBooks = books.filter((book) => book.deletedAt);
  $("#project-count").textContent = `${activeBooks.length} ${activeBooks.length === 1 ? "книга" : activeBooks.length >= 2 && activeBooks.length <= 4 ? "книги" : "книг"}`;
  $("#empty-state").classList.toggle("hidden", activeBooks.length > 0);
  $("#library-controls").hidden = activeBooks.length === 0;
  $("#trash-count").textContent = String(trashedBooks.length);
  const search = $("#library-search").value.trim().toLocaleLowerCase();
  const genre = $("#library-genre").value;
  const sort = $("#library-sort").value;
  const chapterTotal = activeBooks.reduce((sum, book) => sum + chaptersFor(book).length, 0);
  const writtenChapters = activeBooks.reduce((sum, book) => sum + completedChapterCount(book), 0);
  const totalWords = activeBooks.reduce((sum, book) => sum + chaptersFor(book)
    .reduce((chapterSum, chapter) => chapterSum + wordCount(chapter?.text || ""), 0), 0);
  renderDailyWritingGoal(totalWords);
  $("#library-insights").hidden = activeBooks.length === 0;
  $("#insight-books").textContent = activeBooks.length.toLocaleString("ru-RU");
  $("#insight-chapters").textContent = `${writtenChapters} / ${chapterTotal}`;
  $("#insight-words").textContent = totalWords.toLocaleString("ru-RU");
  const genreImages = {
    "Романтика": "/assets/visuals/genre-romance.webp",
    "Фэнтези": "/assets/visuals/genre-fantasy.webp",
    "Мистика и хоррор": "/assets/visuals/genre-horror.webp",
    "Детектив": "/assets/visuals/genre-detective.webp",
    "Приключения": "/assets/visuals/genre-adventure.webp",
    "Драма": "/assets/visuals/genre-drama.webp"
  };
  const visibleBooks = activeBooks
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
  $("#library-no-results").hidden = activeBooks.length === 0 || visibleBooks.length > 0;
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
    const coverImage = genreImages[book.genre] || "/assets/visuals/hero-library.webp";
    const sectionName = format === "short_story" ? "частей" : "глав";
    const volumeLabel = `${words.toLocaleString("ru-RU")} слов`;
    card.innerHTML = `<img class="book-card-image" src="${coverImage}" alt="" loading="lazy"><span class="book-card-shade"></span><span class="card-genre">${escapeHtml(formatLabel)} · ${escapeHtml(book.genre)} · ${book.language === "en" ? "English" : "Русский"}</span><h3>${escapeHtml(book.title)}</h3><span class="card-meta">${completed} из ${chapters.length} ${sectionName} · ${volumeLabel}</span><span class="card-progress"><span>${progress}% готово</span><span class="card-progress-track" aria-hidden="true"><span style="width:${progress}%"></span></span></span><span class="book-card-open" aria-hidden="true">Открыть <b>↗</b></span>`;
    card.addEventListener("click", () => openBook(book.id));
    grid.append(card);
  }
  renderTrash(trashedBooks);
}

function renderTrash(trashedBooks) {
  const list = $("#trash-list");
  list.replaceChildren();
  $("#trash-empty").hidden = trashedBooks.length > 0;
  for (const book of trashedBooks) {
    const row = document.createElement("div");
    row.className = "trash-row";
    const details = document.createElement("span");
    const title = document.createElement("strong");
    title.textContent = book.title || "Без названия";
    const expiry = document.createElement("small");
    const daysLeft = Math.max(0, Math.ceil((Number(book.deletedAt) + TRASH_RETENTION_MS - Date.now()) / 86400000));
    expiry.textContent = `Удалится через ${daysLeft} дн.`;
    details.append(title, expiry);
    const actions = document.createElement("span");
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "button button-secondary button-small";
    restore.dataset.trashAction = "restore";
    restore.dataset.bookId = book.id;
    restore.textContent = "Восстановить";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button button-danger button-small";
    remove.dataset.trashAction = "delete";
    remove.dataset.bookId = book.id;
    remove.textContent = "Удалить навсегда";
    actions.append(restore, remove);
    row.append(details, actions);
    list.append(row);
  }
}

function wordCount(text) {
  return (text.trim().match(/\S+/g) || []).length;
}

function localDateKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function dailyWritingStorageKey() {
  return `${DAILY_WRITING_GOAL_KEY}.${cloudUserId || "local"}`;
}

function saveDailyWritingState(state) {
  try {
    localStorage.setItem(dailyWritingStateKey, JSON.stringify(state));
    return true;
  } catch (error) {
    console.error("Could not save daily writing goal.", error);
    showToast("Не удалось сохранить дневную цель в этом браузере.", true);
    return false;
  }
}

function renderDailyWritingGoal(totalWords) {
  const key = dailyWritingStorageKey();
  const today = localDateKey();
  if (dailyWritingStateKey !== key || !dailyWritingState || dailyWritingState.date !== today) {
    let stored = null;
    try {
      stored = JSON.parse(localStorage.getItem(key) || "null");
    } catch (error) {
      console.error("Could not read daily writing goal.", error);
    }
    const goal = Number.isInteger(stored?.goal)
      && stored.goal >= MIN_DAILY_WRITING_GOAL
      && stored.goal <= MAX_DAILY_WRITING_GOAL
      ? stored.goal
      : DEFAULT_DAILY_WRITING_GOAL;
    dailyWritingStateKey = key;
    dailyWritingState = stored?.date === today && Number.isInteger(stored?.startingWords) && stored.startingWords >= 0
      ? { date: today, startingWords: stored.startingWords, goal }
      : { date: today, startingWords: totalWords, goal };
    if (stored?.date !== today || stored?.goal !== goal) saveDailyWritingState(dailyWritingState);
  }

  const writtenWords = Math.max(0, totalWords - dailyWritingState.startingWords);
  const progress = $("#daily-goal-progress");
  progress.max = dailyWritingState.goal;
  progress.value = Math.min(writtenWords, dailyWritingState.goal);
  progress.setAttribute("aria-valuetext", `${writtenWords} из ${dailyWritingState.goal} слов`);
  $("#daily-goal-status").textContent = writtenWords >= dailyWritingState.goal
    ? `Цель достигнута! ${writtenWords.toLocaleString("ru-RU")} слов сегодня`
    : `${writtenWords.toLocaleString("ru-RU")} из ${dailyWritingState.goal.toLocaleString("ru-RU")} слов · осталось ${(dailyWritingState.goal - writtenWords).toLocaleString("ru-RU")}`;
  $("#daily-writing-goal").value = String(dailyWritingState.goal);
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

async function apiGenerate(kind, book, chapter, options = {}) {
  const chapterIndex = chapter ? book.chapters.findIndex((item) => item.id === chapter.id) : -1;
  const previousSummaries = chapterIndex > 0
    ? book.chapters.slice(Math.max(0, chapterIndex - 8), chapterIndex).map((item) =>
      `${item.title}: ${(item.text || item.summary || "").slice(0, 500)}`)
    : [];
  const previousExcerpt = chapterIndex > 0
    ? (book.chapters[chapterIndex - 1].text || "").slice(-1500)
    : "";
  const compactBook = {
    title: book.title,
    format: book.format === "short_story" ? "short_story" : "novel",
    idea: String(book.idea || "").slice(0, kind === "consistency" ? 2500 : 5000),
    details: String(book.details || "").slice(0, kind === "consistency" ? 1500 : 3000),
    characters: String(book.characters || "").slice(0, kind === "consistency" ? 2000 : 4000),
    worldNotes: String(book.worldNotes || "").slice(0, kind === "consistency" ? 1500 : 3000),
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
      previousSummaries,
      previousExcerpt,
      selectedText: options.selectedText,
      revisionMode: options.revisionMode,
      chapters: options.chapters
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Ошибка генератора (${response.status}).`);
  return data;
}

async function checkBookConsistency() {
  const book = getActiveBook();
  if (!book) return;
  const button = $("#check-consistency");
  const status = $("#book-generation-status");
  button.disabled = true;
  status.hidden = false;
  $("#book-generation-status-text").textContent = "Проверяем план и выдержки глав…";
  const chapters = book.chapters.slice(0, 16).map((chapter) => {
    const text = chapter.text || "";
    const excerpt = text.length <= 450 ? text : `${text.slice(0, 300)}\n[…]\n${text.slice(-150)}`;
    return {
      title: chapter.title || "Без названия",
      summary: (chapter.summary || "").slice(0, 350),
      text: excerpt
    };
  });
  try {
    const result = await apiGenerate("consistency", book, null, { chapters });
    if (!result.text?.trim()) throw new Error("Проверка не вернула отчёт.");
    $("#consistency-report-text").textContent = result.text.trim();
    $("#consistency-report-dialog").showModal();
  } catch (error) {
    showToast(error.message || "Не удалось проверить согласованность.", true);
  } finally {
    button.disabled = false;
    status.hidden = true;
  }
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
  const canShareBook = Boolean(cloudClient && cloudSession && cloudUserId && !book.deletedAt);
  $("#share-book").hidden = !canShareBook;
  $("#revoke-share").hidden = !canShareBook;
  $("#share-status").textContent = "";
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

function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createBookShare(event) {
  event.preventDefault();
  const book = getActiveBook();
  const status = $("#share-dialog-status");
  if (!book || !cloudClient || !cloudSession || !cloudUserId) {
    status.textContent = "Для ссылки войдите в аккаунт и откройте облачную книгу.";
    return;
  }
  const button = $("#create-share");
  button.disabled = true;
  status.textContent = "Создаём ссылку…";
  $("#share-link-result").hidden = true;
  try {
    if (!window.crypto?.getRandomValues || !window.crypto?.subtle) {
      throw new Error("Браузер не поддерживает безопасную генерацию ссылки. Откройте сайт по HTTPS.");
    }
    const tokenBytes = window.crypto.getRandomValues(new Uint8Array(32));
    const token = base64UrlEncode(tokenBytes);
    const digest = await window.crypto.subtle.digest("SHA-256", tokenBytes);
    const { error } = await cloudClient.rpc("create_book_share_link", {
      p_book_id: book.id,
      p_token_hash: bytesToHex(new Uint8Array(digest)),
      p_expires_days: Number($("#share-expiry").value)
    });
    if (error) throw error;
    const shareUrl = new URL("/", window.location.origin);
    shareUrl.hash = new URLSearchParams({ share: token }).toString();
    $("#share-url").value = shareUrl.href;
    $("#share-link-result").hidden = false;
    status.textContent = "Ссылка создана. Сохраните её сейчас: токен не хранится на сервере и повторно не показывается.";
    $("#share-status").textContent = "Активная ссылка создана; её срок действия ограничен выбранным периодом.";
  } catch (error) {
    console.error("Could not create a book share link.", error);
    status.textContent = `Не удалось создать ссылку: ${error.message || "ошибка Supabase"}`;
  } finally {
    button.disabled = false;
  }
}

async function revokeBookShare() {
  const book = getActiveBook();
  if (!book || !cloudClient || !cloudSession || !cloudUserId) {
    showToast("Для отзыва ссылки войдите в аккаунт.", true);
    return;
  }
  if (!window.confirm("Отозвать публичную ссылку на эту книгу? Все ранее созданные ссылки перестанут работать.")) return;
  const button = $("#revoke-share");
  button.disabled = true;
  try {
    const { data, error } = await cloudClient.rpc("revoke_book_share_link", { p_book_id: book.id });
    if (error) throw error;
    $("#share-status").textContent = data ? "Публичная ссылка отозвана." : "Для этой книги не было активной ссылки.";
  } catch (error) {
    console.error("Could not revoke a book share link.", error);
    $("#share-status").textContent = `Не удалось отозвать ссылку: ${error.message || "ошибка Supabase"}`;
    showToast("Не удалось отозвать публичную ссылку.", true);
  } finally {
    button.disabled = false;
  }
}

async function loadSharedBook(token) {
  document.body.classList.add("shared-mode");
  $("#shared-book-page").hidden = false;
  history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  const status = $("#shared-book-status");
  try {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Ссылка некорректна или повреждена.");
    if (!window.crypto?.subtle || !window.supabase?.createClient) {
      throw new Error("Не удалось загрузить защищённый просмотрщик. Проверьте подключение и откройте ссылку повторно.");
    }
    const tokenBase64 = token.replace(/-/g, "+").replace(/_/g, "/");
    const tokenBinary = atob(tokenBase64 + "=".repeat((4 - tokenBase64.length % 4) % 4));
    const tokenBytes = Uint8Array.from(tokenBinary, (character) => character.charCodeAt(0));
    if (tokenBytes.length !== 32) throw new Error("Ссылка некорректна или повреждена.");
    const digest = await window.crypto.subtle.digest("SHA-256", tokenBytes);

    const configResponse = await fetch("/api/config");
    if (!configResponse.ok) throw new Error(`Не удалось подключиться к сайту (${configResponse.status}).`);
    const config = await configResponse.json();
    if (!config.supabaseUrl || !config.supabaseAnonKey) throw new Error("Публичный просмотр временно недоступен.");
    const publicClient = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    const { data, error } = await publicClient.rpc("get_shared_book", {
      p_token_hash: bytesToHex(new Uint8Array(digest))
    });
    if (error) throw error;
    if (!data || typeof data !== "object" || typeof data.title !== "string" || !Array.isArray(data.chapters)) {
      throw new Error("Ссылка недействительна, отозвана или срок её действия истёк.");
    }
    const chapters = data.chapters;
    const totalLength = chapters.reduce((sum, chapter) => sum + (typeof chapter?.text === "string" ? chapter.text.length : 0), 0);
    if (chapters.length > 16 || totalLength > 2_000_000) {
      throw new Error("Эта книга слишком велика для безопасного просмотра по ссылке.");
    }

    $("#shared-book-title").textContent = data.title.slice(0, 300);
    const metadata = [data.author, data.genre, data.language]
      .filter((value) => typeof value === "string" && value.trim())
      .map((value) => value.slice(0, 100));
    $("#shared-book-meta").textContent = metadata.join(" · ");
    const container = $("#shared-book-chapters");
    container.replaceChildren();
    chapters.forEach((chapter, index) => {
      const section = document.createElement("section");
      section.className = "shared-chapter";
      const heading = document.createElement("h2");
      heading.textContent = `${index + 1}. ${typeof chapter?.title === "string" ? chapter.title : "Без названия"}`;
      section.append(heading);
      if (typeof chapter?.summary === "string" && chapter.summary.trim()) {
        const summary = document.createElement("p");
        summary.className = "shared-chapter-summary";
        summary.textContent = chapter.summary;
        section.append(summary);
      }
      if (typeof chapter?.text === "string" && chapter.text.trim()) {
        const text = document.createElement("div");
        text.className = "shared-chapter-text";
        text.textContent = chapter.text;
        section.append(text);
      } else {
        const empty = document.createElement("p");
        empty.className = "shared-chapter-summary";
        empty.textContent = "Текст этой главы пока не добавлен.";
        section.append(empty);
      }
      container.append(section);
    });
    $("#shared-book-content").hidden = false;
    $("#shared-reader-controls").hidden = false;
    document.title = `${data.title.slice(0, 100)} · Литера`;
    status.hidden = true;
  } catch (error) {
    console.error("Could not load the shared book.", error);
    status.textContent = error.message || "Не удалось загрузить книгу. Проверьте ссылку и подключение.";
  }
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
  const conflictExists = cloudConflicts.has(book.id);
  $("#save-conflict-actions").hidden = !conflictExists;
  if (conflictExists) $("#save-status").textContent = "Книга изменена в другой вкладке. Выберите версию.";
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
  $("#compare-version").disabled = !versions.length;
  $("#restore-version").disabled = !versions.length;
}

function renderVersionDiff(beforeText, afterText) {
  const before = beforeText.split("\n");
  const after = afterText.split("\n");
  const left = $("#compare-version-text");
  const right = $("#compare-current-text");
  left.replaceChildren();
  right.replaceChildren();
  let operations = [];

  if ((before.length + 1) * (after.length + 1) <= 200_000) {
    const width = after.length + 1;
    const lengths = new Uint32Array((before.length + 1) * width);
    for (let i = before.length - 1; i >= 0; i -= 1) {
      for (let j = after.length - 1; j >= 0; j -= 1) {
        const index = i * width + j;
        lengths[index] = before[i] === after[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[index + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < before.length || j < after.length) {
      if (i < before.length && j < after.length && before[i] === after[j]) {
        operations.push(["same", before[i]]);
        i += 1;
        j += 1;
      } else if (i < before.length && (j >= after.length
        || lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) {
        operations.push(["removed", before[i]]);
        i += 1;
      } else {
        operations.push(["added", after[j]]);
        j += 1;
      }
    }
  } else {
    let prefix = 0;
    while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < before.length - prefix && suffix < after.length - prefix
      && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
    if (prefix) operations.push(["same", before.slice(0, prefix).join("\n")]);
    const removed = before.slice(prefix, before.length - suffix);
    const added = after.slice(prefix, after.length - suffix);
    if (removed.length) operations.push(["removed", removed.join("\n")]);
    if (added.length) operations.push(["added", added.join("\n")]);
    if (suffix) operations.push(["same", before.slice(before.length - suffix).join("\n")]);
  }

  for (const [kind, line] of operations) {
    const target = kind === "added" ? right : left;
    const other = kind === "added" ? left : right;
    if (kind === "same") {
      left.append(document.createTextNode(`${line}\n`));
      right.append(document.createTextNode(`${line}\n`));
      continue;
    }
    const marked = document.createElement("span");
    marked.className = `diff-${kind}`;
    marked.textContent = `${line}\n`;
    target.append(marked);
    other.append(document.createTextNode("\n"));
  }
}

function speechChunks(text, maxLength = 1800) {
  const normalized = text.replace(/\s+/g, " ").trim();
  const sentences = normalized.match(/[^.!?…]+[.!?…]+["»”')\]]*|[^.!?…]+$/gu) || [];
  const chunks = [];
  let current = "";
  for (const sentence of sentences) {
    let remaining = sentence.trim();
    while (remaining.length > maxLength) {
      const splitAt = remaining.lastIndexOf(" ", maxLength);
      const boundary = splitAt > 0 ? splitAt : maxLength;
      const part = remaining.slice(0, boundary).trim();
      if (current) chunks.push(current);
      chunks.push(part);
      current = "";
      remaining = remaining.slice(boundary).trim();
    }
    if (remaining && `${current} ${remaining}`.trim().length > maxLength) {
      if (current) chunks.push(current);
      current = remaining;
    } else {
      current = `${current} ${remaining}`.trim();
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function stopChapterSpeech(updateStatus = true) {
  speechGeneration += 1;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  $("#read-chapter").disabled = false;
  $("#stop-reading").disabled = true;
  if (updateStatus) $("#reading-status").textContent = "Озвучивание остановлено.";
}

function readChapterAloud() {
  if (!("speechSynthesis" in window) || !("SpeechSynthesisUtterance" in window)) {
    showToast("В этом браузере озвучивание не поддерживается.", true);
    return;
  }
  saveChapter(false);
  const book = getActiveBook();
  const chapter = book?.chapters.find((item) => item.id === activeChapterId);
  const chunks = speechChunks($("#chapter-text").value);
  if (!chapter || !chunks.length) return showToast("В главе пока нет текста для озвучивания.", true);
  window.speechSynthesis.cancel();
  const generation = ++speechGeneration;
  const language = book.language === "en" ? "en-US" : "ru-RU";
  let index = 0;
  const voices = window.speechSynthesis.getVoices();
  const voice = voices.find((item) => item.lang.toLowerCase() === language.toLowerCase())
    || voices.find((item) => item.lang.toLowerCase().startsWith(language.slice(0, 2)));
  $("#read-chapter").disabled = true;
  $("#stop-reading").disabled = false;
  $("#reading-status").textContent = `Озвучиваем главу «${chapter.title || "Без названия"}»…`;
  const speakNext = () => {
    if (generation !== speechGeneration) return;
    if (index >= chunks.length) {
      $("#read-chapter").disabled = false;
      $("#stop-reading").disabled = true;
      $("#reading-status").textContent = "Озвучивание завершено.";
      return;
    }
    const utterance = new SpeechSynthesisUtterance(chunks[index]);
    utterance.lang = language;
    utterance.rate = 1;
    if (voice) utterance.voice = voice;
    utterance.onend = () => {
      if (generation !== speechGeneration) return;
      index += 1;
      speakNext();
    };
    utterance.onerror = (event) => {
      if (generation !== speechGeneration || event.error === "canceled" || event.error === "interrupted") return;
      stopChapterSpeech(false);
      $("#reading-status").textContent = "Не удалось озвучить главу.";
      showToast("Браузер не смог продолжить озвучивание.", true);
    };
    window.speechSynthesis.speak(utterance);
  };
  speakNext();
}

function compareChapterVersion() {
  const book = getActiveBook();
  const chapter = book?.chapters.find((item) => item.id === activeChapterId);
  const version = chapter?.versions?.find((item) => item.id === $("#chapter-version-select").value);
  if (!chapter || !version) return showToast("Выберите сохранённую версию главы.", true);
  saveChapter(false);
  $("#compare-version-heading").textContent = `${version.title} · ${new Date(version.createdAt).toLocaleString("ru-RU")}`;
  $("#compare-current-heading").textContent = `${chapter.title || "Без названия"} · Сейчас`;
  renderVersionDiff(version.text, $("#chapter-text").value);
  $("#version-compare-dialog").showModal();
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
  scheduleVersionSnapshot();
  updateEditorCount();
  if (cloudConflicts.has(book.id)) {
    $("#save-status").textContent = "Книга изменена в другой вкладке. Выберите версию.";
  } else {
    $("#save-status").textContent = `Сохранено на устройстве · ${new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
  }
  if (showMessage) showToast("Глава сохранена.");
}

function scheduleVersionSnapshot() {
  if (versionSnapshotTimer || !$("#editor-view").classList.contains("active")) return;
  versionSnapshotTimer = setTimeout(() => {
    versionSnapshotTimer = null;
    const book = getActiveBook();
    const chapter = book?.chapters.find((item) => item.id === activeChapterId);
    if (!book || !chapter || !saveChapterVersion(chapter, "Автоснимок")) return;
    book.updatedAt = Date.now();
    persist();
    renderChapterVersions(chapter);
    $("#save-status").textContent = "Автоснимок версии сохранён";
  }, VERSION_SNAPSHOT_INTERVAL_MS);
}

function updateEditorCount() {
  const words = wordCount($("#chapter-text").value);
  const minutes = Math.ceil(words / 200);
  const readingTime = words === 0 ? "0 мин чтения" : minutes < 2 ? "≈ 1 мин чтения" : `≈ ${minutes} мин чтения`;
  $("#editor-word-count").textContent = `${words.toLocaleString("ru-RU")} слов · ${readingTime}`;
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

async function reviseSelection() {
  const book = getActiveBook();
  const chapter = book?.chapters.find((item) => item.id === activeChapterId);
  const editor = $("#chapter-text");
  if (!book || !chapter) return;
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  if (start === end) return showToast("Сначала выделите фрагмент текста.", true);
  const selectedText = editor.value.slice(start, end);
  if (selectedText.length > 5000) return showToast("Выделите фрагмент короче 5 000 символов.", true);

  saveChapterVersion(chapter, "Перед точечной правкой");
  persist();
  renderChapterVersions(chapter);
  const button = $("#revise-selection");
  const status = $("#generation-status");
  button.disabled = true;
  editor.disabled = true;
  editor.setAttribute("aria-busy", "true");
  status.hidden = false;
  $("#generation-status-text").textContent = "Обрабатываем выделенный фрагмент…";
  try {
    const result = await apiGenerate("revise", book, chapter, {
      selectedText,
      revisionMode: $("#revision-mode").value
    });
    if (!result.text?.trim()) throw new Error("Сервис вернул пустой фрагмент.");
    const replacement = result.text.trim();
    editor.value = editor.value.slice(0, start) + replacement + editor.value.slice(end);
    const cursor = start + replacement.length;
    editor.setSelectionRange(cursor, cursor);
    saveChapter(false);
    $("#generation-status-text").textContent = "Фрагмент изменён и сохранён.";
    showToast("Фрагмент изменён. Остальной текст главы не затронут.");
  } catch (error) {
    $("#generation-status-text").textContent = "Не удалось изменить фрагмент.";
    showToast(error.message || "Не удалось изменить фрагмент.", true);
  } finally {
    editor.disabled = false;
    editor.setAttribute("aria-busy", "false");
    button.disabled = false;
    setTimeout(() => { status.hidden = true; }, 2200);
  }
}

function downloadText() {
  const book = getActiveBook();
  if (!book) return;
  const sectionName = book.format === "short_story" ? "Часть" : "Глава";
  const contents = book.chapters.map((chapter, index) => `${sectionName} ${index + 1}. ${chapter.title}\n\n${chapter.text || "[Глава ещё не написана]"}`).join("\n\n");
  downloadBlob(`${book.title}\n\n${book.idea}\n\n${contents}`, `${safeFilename(book.title)}.txt`, "text/plain;charset=utf-8");
}

function downloadMarkdown() {
  const book = getActiveBook();
  if (!book) return;
  const lines = [`# ${book.title}`, ""];
  if (book.author?.trim()) lines.push(`**Автор:** ${book.author}`, "");
  if (book.genre?.trim()) lines.push(`**Жанр:** ${book.genre}`, "");
  if (book.idea?.trim()) lines.push(book.idea.trim(), "");
  const sectionName = book.format === "short_story" ? "Часть" : "Глава";
  book.chapters.forEach((chapter, index) => {
    lines.push(`## ${sectionName} ${index + 1}. ${chapter.title || "Без названия"}`, "");
    if (chapter.summary?.trim()) lines.push(`> ${chapter.summary.trim().replace(/\r?\n/g, "\n> ")}`, "");
    lines.push(chapter.text?.trim() || "_Текст ещё не написан._", "");
  });
  downloadBlob(lines.join("\n").trimEnd() + "\n", `${safeFilename(book.title)}.md`, "text/markdown;charset=utf-8");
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

const BACKUP_KDF_ITERATIONS = 310_000;

function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (typeof value !== "string" || value.length > 6_700_000) throw new Error("Повреждённый зашифрованный файл.");
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function deriveBackupKey(passphrase, salt, usage) {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: BACKUP_KDF_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage]
  );
}

async function exportEncryptedBackup() {
  if (!crypto?.subtle) return showToast("Зашифрованные копии доступны только в безопасном контексте HTTPS.", true);
  const passphrase = window.prompt("Придумайте фразу-пароль для копии (не менее 12 символов). Мы не храним её.");
  if (passphrase === null) return;
  if (passphrase.length < 12) return showToast("Фраза-пароль должна содержать не менее 12 символов.", true);
  const confirmation = window.prompt("Повторите фразу-пароль. Потерянную фразу восстановить нельзя.");
  if (confirmation === null) return;
  if (passphrase !== confirmation) return showToast("Фразы-пароли не совпадают.", true);
  try {
    const backup = {
      app: "Litera",
      version: 1,
      exportedAt: new Date().toISOString(),
      books
    };
    const plain = new TextEncoder().encode(JSON.stringify(backup));
    if (plain.length > 3_500_000) {
      throw new Error("Копия слишком большая для зашифрованного файла. Экспортируйте отдельные книги.");
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveBackupKey(passphrase, salt, "encrypt");
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
    const envelope = {
      app: "Litera",
      version: 2,
      encrypted: true,
      cipher: "AES-256-GCM",
      kdf: "PBKDF2-SHA-256",
      iterations: BACKUP_KDF_ITERATIONS,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(ciphertext))
    };
    downloadBlob(JSON.stringify(envelope), "litera-encrypted-backup.json", "application/json;charset=utf-8");
    showToast("Зашифрованная копия скачана. Храните фразу-пароль отдельно от файла.");
  } catch (error) {
    console.error("Could not encrypt the library backup.", error);
    showToast(error.message || "Не удалось создать зашифрованную копию.", true);
  }
}

async function decryptBackup(envelope) {
  if (!crypto?.subtle) throw new Error("Расшифровка доступна только в безопасном контексте HTTPS.");
  if (envelope?.app !== "Litera" || envelope.version !== 2 || envelope.encrypted !== true
    || envelope.cipher !== "AES-256-GCM" || envelope.kdf !== "PBKDF2-SHA-256"
    || envelope.iterations !== BACKUP_KDF_ITERATIONS) {
    throw new Error("Формат зашифрованной копии не поддерживается.");
  }
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  if (salt.length !== 16 || iv.length !== 12) throw new Error("Повреждённый зашифрованный файл.");
  const passphrase = window.prompt("Введите фразу-пароль от резервной копии.");
  if (passphrase === null) return null;
  if (passphrase.length < 12) throw new Error("Фраза-пароль должна содержать не менее 12 символов.");
  try {
    const key = await deriveBackupKey(passphrase, salt, "decrypt");
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, base64ToBytes(envelope.ciphertext));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new Error("Не удалось расшифровать копию. Проверьте фразу-пароль и целостность файла.");
  }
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
    updatedAt: timestamp(book.updatedAt),
    deletedAt: book.deletedAt ? timestamp(book.deletedAt) : null
  };
}

async function importBackup(file) {
  if (!file) return;
  if (file.size > 5_000_000) {
    showToast("Файл резервной копии больше 5 МБ.", true);
    return;
  }
  try {
    let backup = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
    if (backup?.encrypted === true) {
      backup = await decryptBackup(backup);
      if (!backup) return;
    }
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
      const { data: savedRows, error } = await cloudClient.from("books")
        .upsert(rows)
        .select("id,updated_at");
      if (error) {
        console.error("Could not import books to Supabase.", error);
        throw new Error("Не удалось синхронизировать резервную копию с облаком.");
      }
      if (!savedRows || savedRows.length !== rows.length) {
        throw new Error("Не удалось подтвердить синхронизацию резервной копии с облаком.");
      }
      for (const row of savedRows) {
        cloudBookVersions.set(row.id, row.updated_at);
      }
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

async function exportBook(format) {
  const book = getActiveBook();
  if (!book) return;
  if (!book.chapters.some((chapter) => chapter.text?.trim())) {
    showToast("Сначала напишите хотя бы одну главу.", true);
    return;
  }
  const config = {
    pdf: { button: $("#download-book"), label: "PDF", path: "pdf" },
    epub: { button: $("#download-epub"), label: "EPUB", path: "epub" },
    docx: { button: $("#download-docx"), label: "DOCX", path: "docx" }
  }[format];
  if (!config) return;
  const { button, label, path } = config;
  button.disabled = true;
  button.textContent = `Создаём ${label}…`;
  try {
    const headers = { "Content-Type": "application/json" };
    const accessToken = await getAccessToken();
    if (accessToken) headers.Authorization = "Bearer " + accessToken;
    const response = await fetch(`/api/export/${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        book: format === "pdf" ? { ...book, pdfTheme: $("#pdf-theme").value } : book
      })
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || `Не удалось создать ${label} (${response.status}).`);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${safeFilename(book.title)}.${path}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`${label} готов и скачивается.`);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = format === "pdf" ? "Скачать PDF" : `Экспорт ${label}`;
  }
}

const downloadPdf = () => exportBook("pdf");

async function signIn(email, password, createAccount = false) {
  if (!cloudClient) return showToast("Вход временно недоступен. Попробуйте позже.", true);
  if (createAccount && password.length < 10) {
    return showToast("Пароль должен содержать не менее 10 символов.", true);
  }
  const method = createAccount ? "signUp" : "signInWithPassword";
  let data;
  let error;
  try {
    ({ data, error } = await cloudClient.auth[method]({ email, password }));
  } catch (requestError) {
    console.error("Authentication request failed.", requestError);
    return showToast(
      createAccount ? "Не удалось создать аккаунт. Попробуйте позже." : "Неверная почта или пароль.",
      true
    );
  }
  if (error) {
    console.error("Authentication request failed.", error);
    return showToast(
      createAccount ? "Не удалось создать аккаунт. Проверьте данные и попробуйте ещё раз." : "Неверная почта или пароль.",
      true
    );
  }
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
    $("#delete-account").hidden = true;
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
  $("#delete-account").hidden = false;
  $("#storage-status").textContent = "Загружаем библиотеку Supabase…";
  setView("library");
  const cachedBooks = loadBooks();
  const { data, error } = await cloudClient.from("books").select("id,book,updated_at").order("updated_at", { ascending: false });
  if (error) {
    renderLibrary();
    $("#storage-status").textContent = "Облако недоступно; показываем сохранённую копию этого устройства.";
    console.error("Could not load books from Supabase.", error);
    showToast("Не удалось подключиться к облаку. Локальная библиотека сохранена.", true);
    return;
  }
  const mergedBooks = new Map((data || [])
    .filter((row) => row.book && typeof row.book === "object")
    .map((row) => [row.id, { book: row.book, updatedAt: Date.parse(row.updated_at) || 0 }]));
  cloudBookVersions.clear();
  for (const row of data || []) {
    if (row.id && row.updated_at) cloudBookVersions.set(row.id, row.updated_at);
  }
  const localDrafts = [];
  for (const book of cachedBooks) {
    const remote = mergedBooks.get(book.id);
    if (!remote || Number(book.updatedAt || 0) > remote.updatedAt) {
      mergedBooks.set(book.id, { book, updatedAt: Number(book.updatedAt || 0) });
      localDrafts.push(book);
    }
  }
  books = [...mergedBooks.values()].map(({ book }) => book);
  await purgeExpiredBooks();
  try {
    localStorage.setItem(storageKey, JSON.stringify(books));
  } catch {
    showToast("Книги загружены из Supabase, но локальный кеш не сохранился.", true);
  }
  $("#storage-status").textContent = `Библиотека Supabase · ${session.user.email || "аккаунт"}`;
  renderLibrary();
  for (const book of localDrafts) await saveCloudBook(book);
}

async function deleteCloudBook(bookId) {
  if (!cloudClient || !cloudUserId) return true;
  try {
    const { error } = await cloudClient.from("books").delete().eq("id", bookId).eq("owner", cloudUserId);
    if (error) throw error;
    cloudBookVersions.delete(bookId);
    cloudConflicts.delete(bookId);
    return true;
  } catch (error) {
    console.error("Could not permanently delete book from Supabase.", error);
    showToast("Не удалось окончательно удалить книгу из облака.", true);
    return false;
  }
}

async function handleTrashAction(action, bookId) {
  const book = books.find((item) => item.id === bookId && item.deletedAt);
  if (!book) return;
  if (action === "restore") {
    book.deletedAt = null;
    book.updatedAt = Date.now();
    clearTimeout(cloudSaveTimer);
    activeBookId = book.id;
    persist();
    clearTimeout(cloudSaveTimer);
    const synced = await saveCloudBook(book);
    activeBookId = null;
    renderLibrary();
    showToast(synced ? "Книга восстановлена." : "Книга восстановлена на этом устройстве; синхронизация не выполнена.", !synced);
    return;
  }
  if (action !== "delete" || !window.confirm(`Удалить «${book.title}» навсегда? Это действие нельзя отменить.`)) return;
  if (!(await deleteCloudBook(bookId))) return;
  books = books.filter((item) => item.id !== bookId);
  persist();
  renderLibrary();
  showToast("Книга удалена навсегда.");
}

async function purgeExpiredBooks() {
  const expired = books.filter((book) => book.deletedAt && Date.now() - Number(book.deletedAt) >= TRASH_RETENTION_MS);
  for (const book of expired) {
    if (await deleteCloudBook(book.id)) books = books.filter((item) => item.id !== book.id);
  }
  if (expired.length) {
    try { localStorage.setItem(storageKey, JSON.stringify(books)); }
    catch { showToast("Не удалось обновить локальный кеш после очистки корзины.", true); }
  }
}

function bindEvents() {
  const showCreate = (genre) => {
    $("#brief-form").reset();
    $("#brief-form").querySelectorAll("details").forEach((details) => { details.open = false; });
    configureCreationFormat("novel");
    if (genre) $("#book-genre").value = genre;
    setView("create");
  };
  $("#nav-library").addEventListener("click", () => { renderLibrary(); setView("library"); });
  $("#retry-service").addEventListener("click", () => { void initializeApp(); });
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
  $("#daily-goal-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("#daily-writing-goal");
    if (!input.reportValidity()) return;
    const goal = Number(input.value);
    if (!Number.isInteger(goal) || goal < MIN_DAILY_WRITING_GOAL || goal > MAX_DAILY_WRITING_GOAL) {
      input.setCustomValidity(`Введите число от ${MIN_DAILY_WRITING_GOAL} до ${MAX_DAILY_WRITING_GOAL}, кратное 100.`);
      input.reportValidity();
      input.setCustomValidity("");
      return;
    }
    const previousGoal = dailyWritingState.goal;
    dailyWritingState.goal = goal;
    const saved = saveDailyWritingState(dailyWritingState);
    if (!saved) dailyWritingState.goal = previousGoal;
    const totalWords = books.filter((book) => !book.deletedAt).reduce((sum, book) => sum + chaptersFor(book)
      .reduce((chapterSum, chapter) => chapterSum + wordCount(chapter?.text || ""), 0), 0);
    renderDailyWritingGoal(totalWords);
    if (saved) showToast("Дневная цель сохранена.");
  });
  window.addEventListener("online", () => { void syncPendingCloudBooks(); });
  $("#keep-local-version").addEventListener("click", () => resolveCloudConflict(false));
  $("#load-cloud-version").addEventListener("click", () => resolveCloudConflict(true));
  $("#trash-list").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-trash-action]");
    if (button) void handleTrashAction(button.dataset.trashAction, button.dataset.bookId);
  });
  $("#back-library").addEventListener("click", () => { renderLibrary(); setView("library"); });
  $("#book-back").addEventListener("click", () => { renderLibrary(); setView("library"); });
  $("#book-characters-edit").addEventListener("input", saveBookNotes);
  $("#book-world-edit").addEventListener("input", saveBookNotes);
  $("#plan-back").addEventListener("click", () => { renderBook(); setView("book"); });
  $("#cancel-plan").addEventListener("click", () => { renderBook(); setView("book"); });
  $("#editor-back").addEventListener("click", () => { saveChapter(false); renderBook(); setView("book"); });
  $("#brief-form").addEventListener("submit", (event) => { event.preventDefault(); createBook(event.currentTarget); });
  $("#export-backup").addEventListener("click", exportBackup);
  $("#export-encrypted-backup").addEventListener("click", () => { void exportEncryptedBackup(); });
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
      console.error("Password recovery request failed.", error);
      showToast("Не удалось отправить ссылку. Попробуйте позже.", true);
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
    clearTimeout(cloudRetryTimer);
    const { error } = await cloudClient.auth.signOut();
    if (error) showToast(`Не удалось выйти: ${error.message}`, true);
  });
  $("#delete-account").addEventListener("click", async () => {
    const email = cloudSession?.user?.email;
    if (!cloudClient || !cloudUserId || !accountDeletionEnabled || !email) {
      showToast("Удаление аккаунта сейчас недоступно.", true);
      return;
    }
    if (!window.confirm(`Удалить аккаунт ${email} и все его книги? Это действие нельзя отменить.`)) return;
    if (window.prompt(`Для подтверждения введите адрес аккаунта: ${email}`) !== email) {
      showToast("Адрес не совпал. Аккаунт не удалён.", true);
      return;
    }
    const button = $("#delete-account");
    button.disabled = true;
    try {
      const accessToken = await getAccessToken();
      const response = await fetch("/api/account", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `Ошибка удаления аккаунта (${response.status}).`);
      }
      let localCacheCleared = true;
      try {
        localStorage.removeItem(storageKey);
        localStorage.removeItem(dailyWritingStorageKey());
      } catch (error) {
        localCacheCleared = false;
        console.error("Could not clear the local book cache after account deletion.", error);
      }
      const { error: signOutError } = await cloudClient.auth.signOut({ scope: "local" });
      if (signOutError) {
        console.error("Could not clear the local session after account deletion.", signOutError);
        showToast("Аккаунт удалён, но локальный сеанс не завершился. Перезагрузите страницу.", true);
        return;
      }
      showToast(localCacheCleared
        ? "Аккаунт и связанные книги удалены."
        : "Аккаунт удалён, но локальный кеш не очистился. Очистите данные сайта в браузере.", !localCacheCleared);
    } catch (error) {
      console.error("Account deletion failed.", error);
      showToast(error.message || "Не удалось удалить аккаунт.", true);
    } finally {
      button.disabled = false;
    }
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
  $("#compare-version").addEventListener("click", compareChapterVersion);
  $("#close-version-compare").addEventListener("click", () => $("#version-compare-dialog").close());
  $("#chapter-text").addEventListener("input", () => { updateEditorCount(); saveChapter(false); });
  $("#editor-title").addEventListener("input", () => saveChapter(false));
  $("#chapter-note").addEventListener("input", () => saveChapter(false));
  $("#regenerate-chapter").addEventListener("click", writeChapter);
  $("#revise-selection").addEventListener("click", () => { void reviseSelection(); });
  $("#read-chapter").addEventListener("click", readChapterAloud);
  $("#stop-reading").addEventListener("click", () => stopChapterSpeech());
  $("#generate-all").addEventListener("click", generateAllChapters);
  $("#download-book").addEventListener("click", downloadPdf);
  $("#download-epub").addEventListener("click", () => { void exportBook("epub"); });
  $("#download-docx").addEventListener("click", () => { void exportBook("docx"); });
  $("#export-text").addEventListener("click", downloadText);
  $("#export-markdown").addEventListener("click", downloadMarkdown);
  $("#check-consistency").addEventListener("click", () => { void checkBookConsistency(); });
  $("#close-consistency-report").addEventListener("click", () => $("#consistency-report-dialog").close());
  $("#reader-font-decrease").addEventListener("click", () => setSharedFontSize(sharedFontSize - 2));
  $("#reader-font-increase").addEventListener("click", () => setSharedFontSize(sharedFontSize + 2));
  $("#print-shared-book").addEventListener("click", () => window.print());
  $("#share-book").addEventListener("click", () => {
    $("#share-dialog-status").textContent = "";
    $("#share-link-result").hidden = true;
    $("#share-url").value = "";
    $("#share-dialog").showModal();
  });
  $("#share-form").addEventListener("submit", createBookShare);
  $("#cancel-share").addEventListener("click", () => $("#share-dialog").close());
  $("#copy-share-url").addEventListener("click", async () => {
    const input = $("#share-url");
    try {
      await navigator.clipboard.writeText(input.value);
      $("#share-dialog-status").textContent = "Ссылка скопирована.";
    } catch (error) {
      console.error("Could not copy the share link.", error);
      input.focus();
      input.select();
      $("#share-dialog-status").textContent = "Не удалось скопировать автоматически. Выделите ссылку и скопируйте её вручную.";
    }
  });
  $("#revoke-share").addEventListener("click", () => { void revokeBookShare(); });
  $("#delete-book").addEventListener("click", () => { $("#confirm-modal").hidden = false; });
  $("#cancel-delete").addEventListener("click", () => { $("#confirm-modal").hidden = true; });
  $("#confirm-modal").addEventListener("click", (event) => { if (event.target === $("#confirm-modal")) $("#confirm-modal").hidden = true; });
  $("#confirm-delete").addEventListener("click", async () => {
    const book = getActiveBook();
    if (!book) return;
    book.deletedAt = Date.now();
    book.updatedAt = Date.now();
    clearTimeout(cloudSaveTimer);
    persist();
    clearTimeout(cloudSaveTimer);
    const synced = await saveCloudBook(book);
    activeBookId = null;
    $("#confirm-modal").hidden = true;
    renderLibrary();
    setView("library");
    showToast(synced ? "Книга перемещена в корзину." : "Книга сохранена в корзине на этом устройстве; облачная синхронизация не выполнена.", !synced);
  });
}

function setSharedFontSize(size) {
  sharedFontSize = Math.max(14, Math.min(24, size));
  $("#shared-book-page").style.setProperty("--shared-font-size", `${sharedFontSize}px`);
  $("#reader-font-size").textContent = `${sharedFontSize} px`;
  $("#reader-font-decrease").disabled = sharedFontSize === 14;
  $("#reader-font-increase").disabled = sharedFontSize === 24;
}

async function initializeApp() {
  if (initializationInProgress) return;
  initializationInProgress = true;
  $("#retry-service").hidden = true;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    let response;
    try {
      response = await fetch("/api/config", { signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) throw new Error(`Ошибка конфигурации сайта (${response.status}).`);
    const config = await response.json();
    $("#api-dot").classList.toggle("ready", Boolean(config.providerConfigured));
    $("#api-dot").classList.toggle("offline", !config.providerConfigured);
    $("#api-status").textContent = config.providerConfigured
      ? `LLM: ${config.provider}`
      : "Генерация временно недоступна";

    cloudEnabled = Boolean(config.supabaseUrl || config.supabaseAnonKey);
    accountDeletionEnabled = Boolean(config.accountDeletionEnabled);
    $("#delete-account").disabled = !accountDeletionEnabled;
    $("#delete-account").title = accountDeletionEnabled
      ? "Удалить аккаунт и все связанные книги"
      : "Удаление будет доступно после настройки серверного ключа Supabase";
    if (cloudEnabled) {
      if (!config.supabaseUrl || !config.supabaseAnonKey) {
        $("#auth-note").textContent = "Вход временно недоступен. Попробуйте позже.";
        $("#storage-status").textContent = "Хранилище временно недоступно.";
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
      await purgeExpiredBooks();
      $("#storage-status").textContent = "Книги хранятся в этом браузере.";
      $("#sign-out").hidden = true;
      renderLibrary();
      setView("library");
    }
  } catch (error) {
    console.error("Litera initialization failed.", error);
    $("#api-dot").classList.add("offline");
    const wakingUp = error.name === "AbortError" || error instanceof TypeError;
    $("#api-status").textContent = wakingUp ? "Сервис запускается" : "Сервис временно недоступен";
    $("#storage-status").textContent = "Показана локальная библиотека этого устройства. Облачные книги доступны после входа и восстановления соединения.";
    $("#retry-service").hidden = false;
    renderLibrary();
    setView("library");
    showToast(wakingUp ? "Сервис просыпается. Повторите подключение через минуту." : "Не удалось подключиться к сервису. Попробуйте позже.", true);
  } finally {
    initializationInProgress = false;
  }
}

bindEvents();
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/service-worker.js").catch((error) => {
    console.error("Could not register the offline app shell.", error);
  });
}
if (sharedBookToken) {
  void loadSharedBook(sharedBookToken);
} else {
  renderLibrary();
  void initializeApp();
}
