/**
 * Acesso e sincronização do APROVADO (Convex + Convex Auth).
 *
 * A autenticação é obrigatória: este módulo controla a tela inicial de
 * login/cadastro, a sessão persistida e a liberação do conteúdo. Sem sessão
 * confirmada, o app não renderiza aulas nem inicia sincronização.
 */
import {
  authErrorMessage,
  CONNECTION_ERROR_MESSAGE,
  MAX_EMAIL_LENGTH,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  validateSignInInput,
  validateSignUpInput,
} from "./auth-utils.js";
import { createCloudRuntime, withTimeout } from "./cloud-runtime.js";
import {
  accountStorageKey,
  acknowledgeOps,
  applyRemoteState,
  countLocalAnswers,
  createOutbox,
  GUEST_CLAIM_KEY,
  GUEST_STORAGE_KEY,
  hasDirtyOutbox,
  LAST_ACCOUNT_KEY,
  MAX_OPS_PER_REQUEST,
  migrationOps,
  normalizeOutbox,
  outboxOpCount,
  outboxStorageKey,
  preferencesFromLocal,
  queueAttempt,
  queueClearLesson,
  queueClearQuestion,
  segmentOps,
  studyStateFromLocal,
} from "./sync-core.js";

const App = window.AprovadoApp;
const cloudConfig = window.APROVADO_CLOUD_CONFIG;
const authCard = document.getElementById("auth-card");
const PROMPT_DISMISS_KEY = "aprovado-guest-migration-prompt-v1";
const AUTH_TIMEOUT_MS = 15000;
const AUTH_REQUEST_TIMEOUT_MS = 12000;
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRY_DELAY_MS = 30000;

let runtime = null;
let account = null;
let accountKey = null;
let activeOutbox = createOutbox();
let generation = 0;
let switching = false;
let syncInFlight = false;
let syncAgain = false;
let pendingPull = false;
let syncTimer = null;
let retryTimer = null;
let retryDelay = 1000;
let lastStamp = 0;
let connection = null;
let wasConnected = false;
let syncError = null;
let header = null;
let dialogMode = null;
let migration = null;
let promptShownThisPage = false;
let authTask = Promise.resolve();
let establishing = false;
let establishingAgain = false;
let authFormMode = "signin";
let authFormBusy = false;
let authView = "loading";
let offlineSession = false;
let booting = true;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJson(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (error) {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.warn("[APROVADO] Não foi possível gravar dados locais:", error);
  }
}

function removeKey(key) {
  try {
    localStorage.removeItem(key);
  } catch (error) {}
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function sameJson(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function nextStamp() {
  lastStamp = Math.max(lastStamp + 1, Date.now());
  return lastStamp;
}

function isReadyForSync() {
  return Boolean(account && accountKey && !switching && App.getStorageKey() === accountKey);
}

function isConnected() {
  if (runtime) {
    try {
      return Boolean(runtime.connectionState().isWebSocketConnected);
    } catch (error) {}
  }
  return Boolean(connection && connection.isWebSocketConnected);
}

function emptyResume() {
  return { current: null, byAula: {}, bySubject: {} };
}

function emptyState(theme, palette) {
  return {
    v: 1,
    theme: theme === "dark" ? "dark" : "light",
    palette: ["blue", "graphite", "emerald"].includes(palette) ? palette : "blue",
    answers: {},
    last: {},
    resume: emptyResume(),
  };
}

function guestState() {
  return App.loadStoredState(App.guestStorageKey) || emptyState("light", "blue");
}

function guestAnswerCount() {
  return countLocalAnswers(guestState().answers);
}

function claimMarker() {
  const marker = readJson(GUEST_CLAIM_KEY, null);
  return marker && typeof marker === "object" && typeof marker.userId === "string"
    ? marker
    : null;
}

function promptDismissals() {
  const value = readJson(PROMPT_DISMISS_KEY, {});
  return value && typeof value === "object" ? value : {};
}

function rememberPromptDismissed() {
  if (!account) return;
  const dismissed = promptDismissals();
  dismissed[account.userId] = guestAnswerCount();
  writeJson(PROMPT_DISMISS_KEY, dismissed);
}

function migrationEligibility() {
  const count = guestAnswerCount();
  const marker = claimMarker();
  const sameUser = marker && account && marker.userId === account.userId;
  const otherUser = marker && account && marker.userId !== account.userId;
  const alreadyCount = sameUser && Number.isFinite(marker.count) ? marker.count : 0;
  return {
    count,
    marker,
    otherUser: Boolean(otherUser),
    eligible: Boolean(account && count > 0 && !otherUser && (!sameUser || count > alreadyCount)),
    alreadyMigrated: Boolean(sameUser && count > 0 && count <= alreadyCount),
  };
}

function formatLastSync(value) {
  if (!Number.isFinite(value)) return "Ainda não sincronizado";
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(value));
  } catch (error) {
    return "Ainda não sincronizado";
  }
}

function focusElement(element) {
  if (!element || typeof element.focus !== "function") return;
  try {
    element.focus({ preventScroll: true });
  } catch (error) {
    element.focus();
  }
}

function setAuthLoading(message = "Verificando sua sessão…") {
  authView = "loading";
  if (!authCard) return;
  authCard.innerHTML = `<div class="auth-loading" role="status">
    <span class="auth-spinner" aria-hidden="true"></span>
    <p>${escapeHtml(message)}</p>
  </div>`;
}

function setAuthStateError({
  view = "connection",
  kicker,
  title,
  message,
  retryLabel = "Tentar novamente",
  allowChangeAccount = false,
}) {
  authView = view;
  if (!authCard) return;
  authCard.innerHTML = `<div class="auth-state auth-state-error" role="alert">
    <p class="auth-state-kicker">${escapeHtml(kicker)}</p>
    <h2 id="auth-title" tabindex="-1">${escapeHtml(title)}</h2>
    <p>${escapeHtml(message)}</p>
    <div class="auth-state-actions">
      <button type="button" class="primary" id="auth-retry">${escapeHtml(retryLabel)}</button>
      ${allowChangeAccount ? '<button type="button" class="auth-link auth-state-link" id="auth-clear-session">Entrar com outra conta</button>' : ""}
    </div>
  </div>`;
  authCard.querySelector("#auth-retry")?.addEventListener("click", () => window.location.reload());
  authCard.querySelector("#auth-clear-session")?.addEventListener("click", async () => {
    try {
      if (runtime) await runtime.signOut();
    } catch (error) {
      console.warn("[APROVADO] Falha ao limpar a sessão:", error);
    }
    showAuthSignIn({ force: true });
  });
  focusElement(authCard.querySelector("#auth-title"));
}

function showAuthUnavailable(message) {
  App.setAuthState("unavailable");
  setAuthStateError({
    view: "unavailable",
    kicker: "ACESSO INDISPONÍVEL",
    title: "Não foi possível abrir o acesso.",
    message,
  });
}

function showAuthConnectionError() {
  App.setAuthState("signed-out");
  setAuthStateError({
    view: "connection",
    kicker: "SEM CONEXÃO",
    title: "Não foi possível confirmar sua sessão.",
    message:
      "O serviço de autenticação não respondeu. Verifique sua conexão e tente novamente. O conteúdo permanece bloqueado até a confirmação.",
    allowChangeAccount: Boolean(runtime),
  });
}

function showAuthSignIn({ force = false, focus = "email" } = {}) {
  if (authView === "signin" && !force) return;
  App.setAuthState("signed-out");
  renderAuthForm("signin", { focus });
}

function renderAuthForm(mode, { email = "", focus = "email" } = {}) {
  const isSignup = mode === "signup";
  authFormMode = isSignup ? "signup" : "signin";
  authFormBusy = false;
  authView = authFormMode;
  if (!authCard) return;
  const title = isSignup ? "Criar sua conta" : "Entrar na sua conta";
  const submitLabel = isSignup ? "Criar conta" : "Entrar";
  const lede = isSignup
    ? "Crie sua conta para começar a estudar e manter seu progresso."
    : "Acesse sua conta para continuar de onde parou.";
  const passwordHint = isSignup
    ? `<p class="auth-hint" id="auth-password-hint">Use pelo menos ${MIN_PASSWORD_LENGTH} caracteres.</p>`
    : "";
  const passwordDescribedBy = isSignup
    ? "auth-password-hint auth-password-error"
    : "auth-password-error";
  const confirmField = isSignup
    ? `<div class="auth-field">
        <label for="auth-password-confirm">Confirmar senha</label>
        <div class="auth-password-row">
          <input id="auth-password-confirm" name="confirmPassword" class="auth-input" type="password" autocomplete="new-password" maxlength="${MAX_PASSWORD_LENGTH}" minlength="${MIN_PASSWORD_LENGTH}" required aria-describedby="auth-password-confirm-error">
          <button type="button" class="auth-password-toggle" id="auth-password-confirm-toggle" aria-controls="auth-password-confirm" aria-label="Mostrar confirmação de senha" aria-pressed="false">Mostrar</button>
        </div>
        <p id="auth-password-confirm-error" class="auth-field-error" role="alert" hidden></p>
      </div>`
    : "";

  authCard.innerHTML = `<form id="auth-form" class="auth-form" data-mode="${authFormMode}" novalidate aria-labelledby="auth-title" aria-busy="false">
    <div class="auth-form-heading">
      <p class="auth-eyebrow">${isSignup ? "PRIMEIRO ACESSO" : "BEM-VINDO DE VOLTA"}</p>
      <h2 id="auth-title" tabindex="-1">${title}</h2>
      <p class="auth-lede">${lede}</p>
    </div>
    <div class="auth-field">
      <label for="auth-email">E-mail</label>
      <input id="auth-email" name="email" class="auth-input" type="email" inputmode="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="${MAX_EMAIL_LENGTH}" value="${escapeHtml(email)}" placeholder="voce@exemplo.com" required aria-describedby="auth-email-error">
      <p id="auth-email-error" class="auth-field-error" role="alert" hidden></p>
    </div>
    <div class="auth-field">
      <label for="auth-password">Senha</label>
      ${passwordHint}
      <div class="auth-password-row">
        <input id="auth-password" name="password" class="auth-input" type="password" autocomplete="${isSignup ? "new-password" : "current-password"}" maxlength="${MAX_PASSWORD_LENGTH}" ${isSignup ? `minlength="${MIN_PASSWORD_LENGTH}"` : ""} required aria-describedby="${passwordDescribedBy}">
        <button type="button" class="auth-password-toggle" id="auth-password-toggle" aria-controls="auth-password" aria-label="Mostrar senha" aria-pressed="false">Mostrar</button>
      </div>
      <p id="auth-password-error" class="auth-field-error" role="alert" hidden></p>
    </div>
    ${confirmField}
    <p class="auth-error" id="auth-error" role="alert" tabindex="-1" hidden></p>
    <button type="submit" class="primary auth-submit" id="auth-submit">${submitLabel}</button>
  </form>
  <p class="auth-switch">${isSignup ? "Já tem uma conta?" : "Ainda não tem conta?"} <button type="button" class="auth-link" id="auth-switch">${isSignup ? "Entrar" : "Criar conta"}</button></p>`;

  const form = authCard.querySelector("#auth-form");
  const emailInput = authCard.querySelector("#auth-email");
  const passwordInput = authCard.querySelector("#auth-password");
  const confirmInput = authCard.querySelector("#auth-password-confirm");
  const errorNode = authCard.querySelector("#auth-error");
  const submit = authCard.querySelector("#auth-submit");
  const switchButton = authCard.querySelector("#auth-switch");
  const fields = {
    email: { input: emailInput, error: authCard.querySelector("#auth-email-error") },
    password: { input: passwordInput, error: authCard.querySelector("#auth-password-error") },
  };
  if (confirmInput) {
    fields.confirmPassword = {
      input: confirmInput,
      error: authCard.querySelector("#auth-password-confirm-error"),
    };
  }
  const fieldOrder = isSignup ? ["email", "password", "confirmPassword"] : ["email", "password"];

  const clearFieldError = (name) => {
    const field = fields[name];
    if (!field) return;
    field.error.textContent = "";
    field.error.hidden = true;
    field.input.setAttribute("aria-invalid", "false");
  };

  const clearFieldErrors = () => {
    fieldOrder.forEach(clearFieldError);
  };

  const showFieldErrors = (errors) => {
    let first = null;
    fieldOrder.forEach((name) => {
      const field = fields[name];
      if (!field) return;
      const message = errors[name] || "";
      field.error.textContent = message;
      field.error.hidden = !message;
      field.input.setAttribute("aria-invalid", message ? "true" : "false");
      if (message && !first) first = field.input;
    });
    if (first) focusElement(first);
  };

  const showFormError = (message) => {
    errorNode.textContent = message;
    errorNode.hidden = false;
    errorNode.focus();
  };

  const clearFormError = () => {
    errorNode.textContent = "";
    errorNode.hidden = true;
  };

  const setBusy = (busy) => {
    authFormBusy = busy;
    form.setAttribute("aria-busy", busy ? "true" : "false");
    [...form.querySelectorAll("input, button"), switchButton].forEach((control) => {
      if (control) control.disabled = busy;
    });
    submit.textContent = busy ? (isSignup ? "Criando conta…" : "Entrando…") : submitLabel;
  };

  fieldOrder.forEach((name) => {
    const field = fields[name];
    field.input.addEventListener("input", () => {
      clearFieldError(name);
      clearFormError();
    });
  });

  const wirePasswordToggle = (button, input, description) => {
    if (!button || !input) return;
    button.addEventListener("click", () => {
      if (authFormBusy) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.textContent = show ? "Ocultar" : "Mostrar";
      button.setAttribute("aria-label", show ? `Ocultar ${description}` : `Mostrar ${description}`);
      button.setAttribute("aria-pressed", show ? "true" : "false");
      focusElement(input);
    });
  };
  wirePasswordToggle(authCard.querySelector("#auth-password-toggle"), passwordInput, "senha");
  wirePasswordToggle(
    authCard.querySelector("#auth-password-confirm-toggle"),
    confirmInput,
    "confirmação de senha",
  );

  switchButton.addEventListener("click", () => {
    if (authFormBusy) return;
    const currentEmail = emailInput.value;
    renderAuthForm(isSignup ? "signin" : "signup", { email: currentEmail, focus: "email" });
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (authFormBusy) return;
    const validation = isSignup
      ? validateSignUpInput({
          email: emailInput.value,
          password: passwordInput.value,
          confirmPassword: confirmInput ? confirmInput.value : "",
        })
      : validateSignInInput({
          email: emailInput.value,
          password: passwordInput.value,
        });
    clearFormError();
    clearFieldErrors();
    if (!validation.valid) {
      showFieldErrors(validation.errors);
      return;
    }
    if (!runtime) {
      showAuthUnavailable("O serviço de autenticação não está disponível neste momento.");
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      showFormError(CONNECTION_ERROR_MESSAGE);
      return;
    }
    setBusy(true);
    try {
      const result = await withTimeout(
        isSignup
          ? runtime.signUp(validation.email, validation.password)
          : runtime.signIn(validation.email, validation.password),
        AUTH_REQUEST_TIMEOUT_MS,
        "autenticação",
      );
      if (result.status !== "complete") {
        if (form.isConnected) {
          showFormError(authErrorMessage(result.userError));
          setBusy(false);
        }
        return;
      }
      if (!account) await establishAccount();
      const active = await waitForAccount(AUTH_TIMEOUT_MS);
      if (!active) {
        if (form.isConnected) {
          showFormError(
            "A autenticação foi concluída, mas a conta ainda não foi carregada. Verifique sua conexão e tente novamente.",
          );
          setBusy(false);
        }
      }
    } catch (error) {
      console.warn("[APROVADO] Falha na autenticação:", error);
      if (form.isConnected) {
        showFormError(CONNECTION_ERROR_MESSAGE);
        setBusy(false);
      }
    }
  });

  if (focus === "email") focusElement(emailInput);
  else focusElement(authCard.querySelector("#auth-title"));
}

function ensureDialog() {
  if (header && header.dialog) return;
  const top = document.querySelector(".top");
  if (!top) return;
  const button = document.createElement("button");
  button.type = "button";
  button.id = "cloud-account-button";
  button.className = "icon-btn cloud-account-button";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-controls", "cloud-dialog");
  button.setAttribute("aria-label", "Entrar na sua conta");
  button.title = "Entrar";
  button.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="8" r="4"></circle><path d="M4 21a8 8 0 0 1 16 0"></path></svg><span class="cloud-status-dot" aria-hidden="true"></span>`;
  const live = document.createElement("span");
  live.id = "cloud-sync-live";
  live.className = "sr-only";
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "polite");
  const wrap = document.createElement("div");
  wrap.className = "cloud-auth-area";
  wrap.append(button, live);
  const appearance = document.getElementById("appearance");
  if (appearance && appearance.parentNode) {
    appearance.parentNode.insertBefore(wrap, appearance);
  } else {
    top.appendChild(wrap);
  }

  const dialog = document.createElement("dialog");
  dialog.id = "cloud-dialog";
  dialog.className = "cloud-dialog";
  dialog.setAttribute("aria-labelledby", "cloud-dialog-title");
  dialog.innerHTML = `<div class="cloud-dialog-head"><h2 id="cloud-dialog-title"></h2><button type="button" class="icon-btn cloud-dialog-close" aria-label="Fechar">×</button></div><div id="cloud-dialog-body"></div>`;
  document.body.appendChild(dialog);
  const closeButton = dialog.querySelector(".cloud-dialog-close");
  closeButton.addEventListener("click", () => {
    if (dialogMode === "migration" && migration && migration.started && !migration.completed) {
      return;
    }
    dialog.close();
  });
  dialog.addEventListener("cancel", (event) => {
    if (dialogMode === "migration" && migration && migration.started && !migration.completed) {
      event.preventDefault();
    }
  });
  dialog.addEventListener("close", onDialogClosed);
  button.addEventListener("click", openAccountOrSignIn);

  header = { button, live, dialog, title: dialog.querySelector("#cloud-dialog-title"), body: dialog.querySelector("#cloud-dialog-body") };
}

function syncErrorMessage(error) {
  const code = error && error.data && typeof error.data === "object" ? error.data.code : null;
  if (code === "QUESTION_NOT_FOUND") {
    return "O catálogo de questões do servidor ainda não foi preparado ou está desatualizado. Avise o responsável pelo APROVADO.";
  }
  if (code === "INVALID_TIMESTAMP" || code === "INVALID_KEY") {
    return "Há uma atividade local com formato inválido que não pôde ser enviada. O progresso local foi mantido.";
  }
  if (code === "UNAUTHENTICATED" || code === "FORBIDDEN") {
    return "Sua sessão não pôde ser validada. Entre novamente na conta.";
  }
  return "Não foi possível sincronizar agora. Suas alterações continuam neste aparelho e serão reenviadas.";
}

function statusSentence() {
  if (!account) return "Você não está autenticado.";
  if (syncError) return syncError;
  if (!isConnected()) {
    if (connection && connection.hasEverConnected) {
      const pending = outboxOpCount(activeOutbox);
      return pending > 0
        ? `Sem conexão. ${pending} alteração(ões) aguardando envio.`
        : "Sem conexão. O progresso local continua salvo neste aparelho.";
    }
    return "Conectando ao servidor…";
  }
  if (hasDirtyOutbox(activeOutbox)) {
    if (syncInFlight) return "Sincronizando…";
    const pending = outboxOpCount(activeOutbox);
    return `${pending} alteração(ões) aguardando envio.`;
  }
  return "Sincronizado.";
}

function syncStateKind() {
  if (!account) return "signed-out";
  if (syncError) return "error";
  if (!isConnected()) return "offline";
  if (hasDirtyOutbox(activeOutbox) || syncInFlight) return "pending";
  return "synced";
}

function updateHeader() {
  if (!header) return;
  const status = statusSentence();
  const kind = syncStateKind();
  const label = account
    ? `Conta de ${account.email}. ${status}`
    : "Entrar na sua conta";
  header.button.setAttribute("aria-label", label);
  header.button.title = account ? label : "Entrar";
  header.button.dataset.state = kind;
  header.button.classList.toggle("is-signed-in", Boolean(account));
  if (header.live.textContent !== status) {
    header.live.textContent = status;
  }
  updateAccountDialog();
}

function closeDialog() {
  if (header && header.dialog.open) header.dialog.close();
}

function setDialogContent(mode, title, bodyHtml) {
  if (!header) return;
  dialogMode = mode;
  header.title.textContent = title;
  header.body.innerHTML = bodyHtml;
  if (!header.dialog.open) header.dialog.showModal();
}

function openNoticeDialog(title, message) {
  setDialogContent(
    "notice",
    title,
    `<p class="cloud-dialog-lede">${escapeHtml(message)}</p><div class="actions cloud-actions"><button type="button" class="primary" id="cloud-notice-close">Entendi</button></div>`,
  );
  header.body.querySelector("#cloud-notice-close")?.addEventListener("click", closeDialog);
  header.body.querySelector("#cloud-notice-close")?.focus();
}

function openAccountOrSignIn() {
  if (!runtime) return;
  if (account) openAccountDialog();
  else showAuthSignIn();
}

async function waitForAccount(timeoutMs = AUTH_TIMEOUT_MS) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (account) return true;
    await delay(120);
  }
  return Boolean(account);
}

function openAccountDialog() {
  if (!account) {
    showAuthSignIn({ force: true });
    return;
  }
  const info = migrationEligibility();
  const migrationBlock = info.otherUser
    ? `<p class="cloud-hint">O progresso local deste aparelho está associado a outra conta e não será importado automaticamente para esta.</p>`
    : info.eligible
      ? `<div class="cloud-migrate-box"><p><strong>Progresso local encontrado.</strong> Existem ${info.count} respostas neste aparelho. Você pode enviá-las para esta conta.</p><button type="button" class="ghost" id="cloud-migrate-local">Migrar progresso local</button></div>`
      : info.alreadyMigrated
        ? `<p class="cloud-hint">O progresso local deste aparelho já foi migrado para esta conta. Ele continua preservado localmente.</p>`
        : "";
  setDialogContent(
    "account",
    "Sua conta",
    `<p class="cloud-dialog-lede">Seu progresso é sincronizado pela conta. O progresso local também fica guardado neste aparelho.</p>
      <dl class="cloud-facts">
        <div><dt>Conta</dt><dd>${escapeHtml(account.email)}</dd></div>
        <div><dt>Progresso neste aparelho</dt><dd id="cloud-local-count">${countLocalAnswers(App.getState().answers)} respostas</dd></div>
        <div><dt>Alterações pendentes</dt><dd id="cloud-pending-count">${outboxOpCount(activeOutbox)}</dd></div>
        <div><dt>Situação</dt><dd id="cloud-account-status">${escapeHtml(statusSentence())}</dd></div>
        <div><dt>Última sincronização</dt><dd id="cloud-last-sync">${escapeHtml(formatLastSync(activeOutbox.lastSyncedAt))}</dd></div>
      </dl>
      <p class="cloud-error" id="cloud-account-error" role="alert" hidden></p>
      <div class="actions cloud-actions">
        <button type="button" class="primary" id="cloud-sync-now">Sincronizar agora</button>
        <button type="button" class="ghost" id="cloud-close-account">Fechar</button>
        <button type="button" class="danger" id="cloud-sign-out">Sair da conta</button>
      </div>
      ${migrationBlock}`,
  );
  const errorNode = header.body.querySelector("#cloud-account-error");
  const showAccountError = (message) => {
    errorNode.textContent = message;
    errorNode.hidden = false;
  };
  header.body.querySelector("#cloud-close-account")?.addEventListener("click", closeDialog);
  header.body.querySelector("#cloud-sync-now")?.addEventListener("click", async () => {
    const syncButton = header.body.querySelector("#cloud-sync-now");
    if (!isConnected()) {
      showAccountError("Sem conexão. Tente novamente quando o servidor estiver acessível.");
      return;
    }
    syncButton.disabled = true;
    syncButton.textContent = "Sincronizando…";
    errorNode.hidden = true;
    try {
      await syncNow({ pull: true });
      if (syncError) showAccountError(syncError);
    } finally {
      if (syncButton.isConnected) {
        syncButton.disabled = false;
        syncButton.textContent = "Sincronizar agora";
      }
      updateAccountDialog();
    }
  });
  header.body.querySelector("#cloud-sign-out")?.addEventListener("click", async () => {
    const pending = outboxOpCount(activeOutbox);
    if (pending > 0) {
      const confirmed = window.confirm(
        `Há ${pending} alteração(ões) pendente(s). Elas serão mantidas e enviadas na próxima vez que você entrar nesta conta. Deseja sair agora?`,
      );
      if (!confirmed) return;
    }
    try {
      await runtime.signOut();
    } catch (error) {
      console.warn("[APROVADO] Falha ao sair:", error);
      showAccountError("Não foi possível encerrar a sessão agora. Tente novamente.");
      return;
    }
    closeDialog();
  });
  header.body.querySelector("#cloud-migrate-local")?.addEventListener("click", () => {
    openMigrationDialog();
  });
  header.body.querySelector("#cloud-sync-now")?.focus();
  updateAccountDialog();
}

function updateAccountDialog() {
  if (!header || dialogMode !== "account") return;
  const statusNode = header.body.querySelector("#cloud-account-status");
  if (!statusNode) return;
  statusNode.textContent = statusSentence();
  const localNode = header.body.querySelector("#cloud-local-count");
  if (localNode) localNode.textContent = `${countLocalAnswers(App.getState().answers)} respostas`;
  const pendingNode = header.body.querySelector("#cloud-pending-count");
  if (pendingNode) pendingNode.textContent = String(outboxOpCount(activeOutbox));
  const lastNode = header.body.querySelector("#cloud-last-sync");
  if (lastNode) lastNode.textContent = formatLastSync(activeOutbox.lastSyncedAt);
  const syncButton = header.body.querySelector("#cloud-sync-now");
  if (syncButton && !syncInFlight) {
    syncButton.disabled = !isConnected();
  }
}

function onDialogClosed() {
  const closedMode = dialogMode;
  if (closedMode === "migration" && migration && !migration.completed) {
    rememberPromptDismissed();
  }
  if (closedMode === "migration") {
    migration = null;
  }
  dialogMode = null;
  if (header && header.button) header.button.focus({ preventScroll: true });
}

function openMigrationDialog() {
  const info = migrationEligibility();
  if (!info.eligible) {
    if (info.otherUser) {
      openNoticeDialog(
        "Progresso local",
        "O progresso local deste aparelho pertence a outra conta e não será importado automaticamente para esta.",
      );
    } else if (info.alreadyMigrated) {
      openNoticeDialog(
        "Progresso local",
        "O progresso local deste aparelho já foi migrado para esta conta. Ele continua preservado localmente.",
      );
    } else {
      openNoticeDialog("Progresso local", "Não há progresso local para migrar.");
    }
    return;
  }
  if (!isConnected()) {
    openNoticeDialog(
      "Sem conexão",
      "A migração precisa que o servidor esteja acessível. Seu progresso local continua salvo; tente novamente quando a conexão voltar.",
    );
    return;
  }
  migration = {
    completed: false,
    count: info.count,
    started: false,
    userId: account.userId,
  };
  setDialogContent(
    "migration",
    "Migrar progresso local",
    `<p class="cloud-dialog-lede">Existem <strong>${info.count}</strong> respostas salvas neste aparelho. A migração vai enviá-las para a sua conta.</p>
      <p>O progresso local será <strong>mantido</strong>. A migração só será marcada como concluída depois que o servidor confirmar o recebimento. Reenviar é seguro: tentativas já confirmadas não são duplicadas.</p>
      <p class="cloud-hint">Respostas já existentes na conta com data mais recente prevalecem; as demais ficam preservadas no histórico.</p>
      <p id="cloud-migration-progress" class="cloud-progress" role="status" aria-live="polite"></p>
      <p id="cloud-migration-error" class="cloud-error" role="alert" hidden></p>
      <div class="actions cloud-actions">
        <button type="button" class="ghost" id="cloud-migration-cancel">Agora não</button>
        <button type="button" class="primary" id="cloud-migration-confirm">Migrar ${info.count} respostas</button>
      </div>`,
  );
  const confirmButton = header.body.querySelector("#cloud-migration-confirm");
  const cancelButton = header.body.querySelector("#cloud-migration-cancel");
  const progressNode = header.body.querySelector("#cloud-migration-progress");
  const errorNode = header.body.querySelector("#cloud-migration-error");
  cancelButton?.addEventListener("click", () => {
    if (migration && migration.started) return;
    closeDialog();
  });
  confirmButton?.addEventListener("click", async () => {
    if (!migration || migration.started) return;
    migration.started = true;
    if (confirmButton) confirmButton.disabled = true;
    if (cancelButton) cancelButton.disabled = true;
    errorNode.hidden = true;
    progressNode.textContent = "Preparando o envio…";
    try {
      await runMigration(progressNode);
      if (!migration || !account || account.userId !== migration.userId) return;
      migration.completed = true;
      const marker = claimMarker();
      if (!marker || marker.userId !== account.userId) {
        writeJson(GUEST_CLAIM_KEY, {
          userId: account.userId,
          count: info.count,
          at: Date.now(),
        });
      } else {
        writeJson(GUEST_CLAIM_KEY, {
          userId: account.userId,
          count: Math.max(info.count, Number(marker.count) || 0),
          at: Date.now(),
        });
      }
      if (typeof runtime !== "undefined") {
        await syncNow({ pull: true }).catch(() => {});
      }
      setDialogContent(
        "migration",
        "Progresso migrado",
        `<p class="cloud-dialog-lede"><strong>${info.count}</strong> respostas foram confirmadas pelo servidor e agora fazem parte da sua conta.</p>
          <p>O progresso local continua salvo neste aparelho.</p>
          <div class="actions cloud-actions">
            <button type="button" class="ghost" id="cloud-migration-close">Fechar</button>
            <button type="button" class="primary" id="cloud-migration-account">Ver minha conta</button>
          </div>`,
      );
      header.body.querySelector("#cloud-migration-close")?.addEventListener("click", closeDialog);
      header.body.querySelector("#cloud-migration-account")?.addEventListener("click", () => {
        migration = null;
        openAccountDialog();
      });
      header.body.querySelector("#cloud-migration-account")?.focus();
      updateHeader();
      refreshArchivedIds();
    } catch (error) {
      console.warn("[APROVADO] Falha na migração:", error);
      if (!migration) return;
      migration.started = false;
      if (confirmButton) confirmButton.disabled = false;
      if (cancelButton) cancelButton.disabled = false;
      progressNode.textContent = "";
      errorNode.textContent = syncErrorMessage(error);
      errorNode.hidden = false;
      if (header && dialogMode === "migration") {
        migration.completed = false;
      }
    }
  });
  confirmButton?.focus();
}

async function runMigration(progressNode) {
  if (!isConnected()) throw new Error("offline");
  const guest = guestState();
  const info = migrationEligibility();
  const currentAccount = account;
  const runGeneration = generation;
  if (!currentAccount || !info.eligible) throw new Error("not-eligible");
  const ops = migrationOps(guest.answers);
  if (ops.length === 0) throw new Error("empty");
  progressNode.textContent = "Aguardando a sincronização da conta antes da migração…";
  const settled = await settlePendingOutbox(REQUEST_TIMEOUT_MS);
  if (generation !== runGeneration || !account || account.userId !== currentAccount.userId) {
    throw new Error("account-changed");
  }
  if (!settled) {
    throw new Error("pending-account");
  }
  const remote = await withTimeout(runtime.getMyState(), REQUEST_TIMEOUT_MS);
  if (generation !== runGeneration || !account || account.userId !== currentAccount.userId) {
    throw new Error("account-changed");
  }
  const chunks = segmentOps(ops, MAX_OPS_PER_REQUEST);
  let sent = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    if (!isConnected()) throw new Error("offline");
    progressNode.textContent = `Enviando respostas: lote ${index + 1} de ${chunks.length}…`;
    const result = await withTimeout(
      runtime.syncProgress({ ops: chunks[index] }),
      REQUEST_TIMEOUT_MS,
    );
    if (generation !== runGeneration || !account || account.userId !== currentAccount.userId) {
      throw new Error("account-changed");
    }
    sent += result.processedAttempts + result.duplicateAttempts;
    progressNode.textContent = `${sent} de ${ops.length} respostas confirmadas pelo servidor…`;
  }

  const guestStudy = studyStateFromLocal(guest);
  const hasGuestStudy =
    Boolean(guestStudy.current) ||
    Object.keys(guestStudy.byAula).length > 0 ||
    Object.keys(guestStudy.bySubject).length > 0 ||
    Object.keys(guestStudy.last).length > 0;
  const payload = { ops: [] };
  if (!remote.preferences) payload.preferences = preferencesFromLocal(guest);
  if (!remote.studyState && hasGuestStudy) payload.studyState = guestStudy;
  if (payload.preferences || payload.studyState) {
    progressNode.textContent = "Confirmando preferências e ponto de retomada…";
    await withTimeout(runtime.syncProgress(payload), REQUEST_TIMEOUT_MS);
  }
  progressNode.textContent = "Servidor confirmou o envio.";
}

function showSyncError(error) {
  syncError = syncErrorMessage(error);
  if (dialogMode === "account") {
    const errorNode = header.body.querySelector("#cloud-account-error");
    if (errorNode) {
      errorNode.textContent = syncError;
      errorNode.hidden = false;
    }
  }
  updateHeader();
}

function scheduleRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  if (!account || !isConnected()) return;
  const wait = retryDelay;
  retryDelay = Math.min(MAX_RETRY_DELAY_MS, Math.max(1000, retryDelay * 2));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (account && isConnected()) void syncNow({ pull: pendingPull });
  }, wait);
}

async function settlePendingOutbox(timeoutMs = REQUEST_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!account) return false;
    if (syncInFlight) {
      await delay(100);
      continue;
    }
    if (!hasDirtyOutbox(activeOutbox)) return true;
    if (!isConnected()) return false;
    await syncNow({ pull: false });
    if (syncError) return false;
    await delay(100);
  }
  return !hasDirtyOutbox(activeOutbox);
}

function scheduleSync(waitMs = 650) {
  if (!account) return;
  if (syncTimer) clearTimeout(syncTimer);
  if (!isConnected()) {
    updateHeader();
    return;
  }
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncNow({ pull: false });
  }, waitMs);
  updateHeader();
}

function persistOutbox() {
  if (!account) return;
  writeJson(outboxStorageKey(account.userId), activeOutbox);
}

function loadOutboxFor(userId) {
  const value = normalizeOutbox(readJson(outboxStorageKey(userId), null));
  let maxTimestamp = Date.now();
  for (const op of value.ops) {
    const stamp = op.kind === "attempt" ? op.answeredAt : op.at;
    if (Number.isFinite(stamp) && stamp > maxTimestamp) maxTimestamp = stamp;
  }
  if (Number.isFinite(value.lastSyncedAt) && value.lastSyncedAt > maxTimestamp) {
    maxTimestamp = value.lastSyncedAt;
  }
  lastStamp = maxTimestamp;
  return value;
}

function installHooks() {
  window.AprovadoCloudHooks = {
    attempt(questionId, record) {
      if (!isReadyForSync() || !record) return;
      const at = Math.max(Number.isFinite(record.at) ? record.at : 0, nextStamp());
      activeOutbox = queueAttempt(activeOutbox, questionId, { ...record, at }, "web");
      persistOutbox();
      scheduleSync();
    },
    clearQuestion(questionId) {
      if (!isReadyForSync()) return;
      activeOutbox = queueClearQuestion(activeOutbox, questionId, nextStamp());
      persistOutbox();
      scheduleSync();
    },
    clearLesson(subject, aula) {
      if (!isReadyForSync()) return;
      activeOutbox = queueClearLesson(activeOutbox, subject, aula, nextStamp());
      persistOutbox();
      scheduleSync();
    },
    preferencesChanged() {
      if (!isReadyForSync()) return;
      const preferences = preferencesFromLocal(App.getState());
      if (
        !activeOutbox.preferencesDirty &&
        sameJson(preferences, activeOutbox.syncedPreferences)
      ) {
        return;
      }
      if (activeOutbox.preferencesDirty && sameJson(preferences, activeOutbox.preferences)) {
        return;
      }
      activeOutbox = { ...activeOutbox, preferences, preferencesDirty: true };
      persistOutbox();
      scheduleSync();
    },
    studyStateChanged() {
      if (!isReadyForSync()) return;
      const studyState = studyStateFromLocal(App.getState());
      if (!activeOutbox.studyDirty && sameJson(studyState, activeOutbox.syncedStudyState)) {
        return;
      }
      if (activeOutbox.studyDirty && sameJson(studyState, activeOutbox.studyState)) {
        return;
      }
      activeOutbox = { ...activeOutbox, studyState, studyDirty: true };
      persistOutbox();
      scheduleSync();
    },
    beforeImport() {
      if (!isReadyForSync()) return true;
      openNoticeDialog(
        "Importar progresso",
        "A importação de arquivo JSON não está disponível para contas sincronizadas nesta versão. O progresso da sua conta continua sendo atualizado pelas respostas dadas no app.",
      );
      return false;
    },
  };
}

function applyRemoteToAccount(remote) {
  const basePreferences = preferencesFromLocal(App.getState());
  const base = emptyState(basePreferences.theme, basePreferences.palette);
  const next = applyRemoteState(base, remote);
  switching = true;
  try {
    App.switchState(accountKey, next);
  } finally {
    switching = false;
  }
  let nextOutbox = {
    ...activeOutbox,
    syncedPreferences: remote.preferences || null,
    syncedStudyState: remote.studyState || null,
  };
  if (!remote.preferences) {
    const preferences = preferencesFromLocal(App.getState());
    if (!sameJson(preferences, nextOutbox.syncedPreferences)) {
      nextOutbox = {
        ...nextOutbox,
        preferences,
        preferencesDirty: true,
      };
    }
  }
  activeOutbox = nextOutbox;
  persistOutbox();
  updateHeader();
}

async function pullRemote(accountGeneration) {
  if (!account || accountGeneration !== generation) return;
  if (hasDirtyOutbox(activeOutbox) || !isConnected()) return;
  const remote = await withTimeout(runtime.getMyState(), REQUEST_TIMEOUT_MS);
  if (!account || accountGeneration !== generation) return;
  if (hasDirtyOutbox(activeOutbox)) {
    pendingPull = true;
    scheduleSync(250);
    return;
  }
  applyRemoteToAccount(remote);
  if (remote.preferences === null && activeOutbox.preferencesDirty) {
    scheduleSync(250);
  }
}

async function syncNow({ pull = false } = {}) {
  if (!account) return;
  if (syncInFlight) {
    syncAgain = true;
    if (pull) pendingPull = true;
    return;
  }
  if (!isConnected()) {
    updateHeader();
    return;
  }
  const runGeneration = generation;
  const currentAccount = account;
  syncInFlight = true;
  syncError = null;
  let failed = false;
  try {
    let guard = 0;
    while (guard < 1000) {
      guard += 1;
      if (generation !== runGeneration || !account || account.userId !== currentAccount.userId) {
        return;
      }
      const outbox = activeOutbox;
      if (outbox.ops.length > 0) {
        if (!isConnected()) throw new Error("offline");
        const chunk = segmentOps(outbox.ops, MAX_OPS_PER_REQUEST)[0];
        const result = await withTimeout(
          runtime.syncProgress({ ops: chunk }),
          REQUEST_TIMEOUT_MS,
        );
        if (generation !== runGeneration || !account || account.userId !== currentAccount.userId) {
          return;
        }
        activeOutbox = acknowledgeOps(activeOutbox, result.ackedOpKeys);
        activeOutbox = {
          ...activeOutbox,
          lastSyncedAt: result.serverTime || activeOutbox.lastSyncedAt,
        };
        persistOutbox();
        retryDelay = 1000;
        updateHeader();
        continue;
      }
      if (outbox.preferencesDirty || outbox.studyDirty) {
        if (!isConnected()) throw new Error("offline");
        const sentPreferences = outbox.preferencesDirty
          ? outbox.preferences || preferencesFromLocal(App.getState())
          : null;
        const sentStudyState = outbox.studyDirty
          ? outbox.studyState || studyStateFromLocal(App.getState())
          : null;
        const payload = { ops: [] };
        if (sentPreferences) payload.preferences = sentPreferences;
        if (sentStudyState) payload.studyState = sentStudyState;
        const result = await withTimeout(
          runtime.syncProgress(payload),
          REQUEST_TIMEOUT_MS,
        );
        if (generation !== runGeneration || !account || account.userId !== currentAccount.userId) {
          return;
        }
        let next = { ...activeOutbox, lastSyncedAt: result.serverTime || activeOutbox.lastSyncedAt };
        if (sentPreferences) {
          if (!activeOutbox.preferences) next = { ...next, preferences: sentPreferences };
          next = { ...next, syncedPreferences: sentPreferences };
          if (
            activeOutbox.preferencesDirty &&
            (!activeOutbox.preferences ||
              sameJson(activeOutbox.preferences, sentPreferences))
          ) {
            next = { ...next, preferencesDirty: false };
          }
        }
        if (sentStudyState) {
          if (!activeOutbox.studyState) next = { ...next, studyState: sentStudyState };
          next = { ...next, syncedStudyState: sentStudyState };
          if (
            activeOutbox.studyDirty &&
            (!activeOutbox.studyState || sameJson(activeOutbox.studyState, sentStudyState))
          ) {
            next = { ...next, studyDirty: false };
          }
        }
        activeOutbox = next;
        persistOutbox();
        retryDelay = 1000;
        updateHeader();
        continue;
      }
      break;
    }
    if (guard >= 1000) {
      throw new Error("sync-loop");
    }
    if (generation === runGeneration && account && account.userId === currentAccount.userId) {
      if (pull || pendingPull) {
        pendingPull = false;
        try {
          await pullRemote(runGeneration);
        } catch (error) {
          console.warn("[APROVADO] Falha ao atualizar dados da nuvem:", error);
        }
      }
      updateHeader();
    }
  } catch (error) {
    failed = true;
    if (generation === runGeneration && account && account.userId === currentAccount.userId) {
      showSyncError(error);
    }
  } finally {
    syncInFlight = false;
    if (account && generation === runGeneration) {
      if (failed && isConnected()) {
        scheduleRetry();
      } else if (hasDirtyOutbox(activeOutbox) && isConnected()) {
        scheduleSync(250);
      } else if (syncAgain && isConnected()) {
        scheduleSync(250);
      }
      if (syncAgain) {
        syncAgain = false;
        if (isConnected() && !hasDirtyOutbox(activeOutbox) && !pendingPull) {
          scheduleSync(250);
        }
      } else if (pendingPull && isConnected() && !hasDirtyOutbox(activeOutbox)) {
        scheduleSync(250);
      }
    } else if (account && isConnected()) {
      scheduleSync(250);
    }
  }
}

function activateAccount(identity) {
  if (!identity || typeof identity.userId !== "string") return;
  if (account && account.userId === identity.userId) {
    const changed = account.email !== identity.email || account.role !== identity.role;
    account = { ...account, email: identity.email, role: identity.role };
    if (changed) {
      writeJson(LAST_ACCOUNT_KEY, { ...account, at: Date.now() });
      updateHeader();
    }
    authView = "signed-in";
    App.setAuthState("signed-in");
    return;
  }
  if (account) {
    teardownAccount({ switchToGuest: false, clearLast: false });
  }
  account = { ...identity };
  accountKey = accountStorageKey(account.userId);
  generation += 1;
  const runGeneration = generation;
  syncError = null;
  pendingPull = false;
  syncAgain = false;
  writeJson(LAST_ACCOUNT_KEY, { ...account, at: Date.now() });
  activeOutbox = loadOutboxFor(account.userId);
  const cached = App.loadStoredState(accountKey);
  const guestPreferences = preferencesFromLocal(App.getState());
  const initial = cached || emptyState(guestPreferences.theme, guestPreferences.palette);
  switching = true;
  try {
    App.switchState(accountKey, initial);
  } finally {
    switching = false;
  }
  updateHeader();
  authView = "signed-in";
  App.setAuthState("signed-in");
  refreshArchivedIds();
  void (async () => {
    await syncNow({ pull: true });
    if (generation !== runGeneration) return;
    updateHeader();
    setTimeout(maybeAutoPromptMigration, 500);
  })();
}

function teardownAccount({ switchToGuest, clearLast }) {
  generation += 1;
  account = null;
  accountKey = null;
  activeOutbox = createOutbox();
  offlineSession = false;
  syncError = null;
  syncInFlight = false;
  syncAgain = false;
  pendingPull = false;
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (clearLast) removeKey(LAST_ACCOUNT_KEY);
  if (switchToGuest) {
    switching = true;
    try {
      const guest = App.loadStoredState(App.guestStorageKey);
      App.switchState(GUEST_STORAGE_KEY, guest || emptyState("light", "blue"));
    } finally {
      switching = false;
    }
  }
  if (dialogMode === "account" || dialogMode === "migration") closeDialog();
  updateHeader();
}

async function fetchIdentity() {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return null;
  try {
    await runtime.waitForAuthentication(8000);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const identity = await withTimeout(runtime.me(), 8000);
        if (identity) return identity;
      } catch (error) {
        if (attempt === 1) throw error;
      }
      if (!isConnected()) break;
      await delay(250);
    }
  } catch (error) {
    console.warn("[APROVADO] Não foi possível obter a identidade:", error);
  }
  return null;
}

async function establishAccount() {
  if (establishing) {
    establishingAgain = true;
    return;
  }
  establishing = true;
  try {
    const identity = await fetchIdentity();
    if (!identity) return;
    if (account && account.userId !== identity.userId) {
      teardownAccount({ switchToGuest: false, clearLast: false });
    }
    activateAccount(identity);
  } finally {
    establishing = false;
    if (establishingAgain) {
      establishingAgain = false;
      await establishAccount();
    }
  }
}

function queueAuthTask(task) {
  authTask = authTask.then(task, task);
  return authTask;
}

function cachedAccountIdentity() {
  const cached = readJson(LAST_ACCOUNT_KEY, null);
  if (!cached || typeof cached.userId !== "string") return null;
  const email = typeof cached.email === "string"
    ? cached.email
    : (typeof cached.username === "string" ? cached.username : "");
  if (!email) return null;
  return { ...cached, email };
}

async function handleInitialAuth(snapshot) {
  if (!snapshot || !snapshot.isAuthenticated) {
    removeKey(LAST_ACCOUNT_KEY);
    showAuthSignIn({ force: true });
    return;
  }
  const cached = cachedAccountIdentity();
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    if (cached) {
      offlineSession = true;
      activateAccount(cached);
      return;
    }
    showAuthConnectionError();
    return;
  }
  setAuthLoading("Verificando sua sessão…");
  try {
    const token = await withTimeout(
      runtime.refreshSession(),
      AUTH_REQUEST_TIMEOUT_MS,
      "sessão",
    );
    if (!token) {
      removeKey(LAST_ACCOUNT_KEY);
      showAuthSignIn({ force: true });
      return;
    }
  } catch (error) {
    console.warn("[APROVADO] Não foi possível renovar a sessão:", error);
    if (typeof navigator !== "undefined" && navigator.onLine === false && cached) {
      offlineSession = true;
      activateAccount(cached);
      return;
    }
    if (!runtime || !runtime.getAuthState().isAuthenticated) {
      removeKey(LAST_ACCOUNT_KEY);
      showAuthSignIn({ force: true });
      return;
    }
    showAuthConnectionError();
    return;
  }
  const identity = await fetchIdentity();
  if (identity) {
    offlineSession = false;
    activateAccount(identity);
    return;
  }
  if (!runtime || !runtime.getAuthState().isAuthenticated) {
    removeKey(LAST_ACCOUNT_KEY);
    showAuthSignIn({ force: true });
    return;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false && cached) {
    offlineSession = true;
    activateAccount(cached);
    return;
  }
  showAuthConnectionError();
}

async function onAuthSnapshot(snapshot) {
  if (!snapshot || snapshot.isLoading) return;
  await queueAuthTask(async () => {
    try {
      if (!snapshot.isAuthenticated) {
        const hadAccount = Boolean(account);
        if (hadAccount) {
          // Bloqueia o conteúdo antes de trocar para o estado local, evitando
          // qualquer flash de dados de outra conta durante a saída.
          App.setAuthState("signed-out");
          teardownAccount({ switchToGuest: true, clearLast: true });
          if (location.hash && location.hash !== "#/") {
            history.replaceState(null, "", "#/");
          }
          showAuthSignIn({ force: true });
        } else {
          removeKey(LAST_ACCOUNT_KEY);
          if (!["signin", "signup"].includes(authView)) {
            showAuthSignIn({ force: true });
          }
        }
        updateHeader();
        return;
      }
      if (account) {
        if (!App.isAuthenticated()) App.setAuthState("signed-in");
        updateHeader();
        return;
      }
      await establishAccount();
      updateHeader();
    } catch (error) {
      console.error("[APROVADO] Erro ao processar a sessão:", error);
    }
  });
}

async function verifyCachedIdentity() {
  const identity = await fetchIdentity();
  if (!identity) return;
  offlineSession = false;
  if (!account) {
    activateAccount(identity);
    return;
  }
  if (account.userId === identity.userId) {
    activateAccount(identity);
  } else {
    teardownAccount({ switchToGuest: false, clearLast: false });
    activateAccount(identity);
  }
}

function refreshArchivedIds() {
  if (!runtime) return;
  void (async () => {
    if (!isConnected()) return;
    try {
      const ids = await runtime.listArchivedIds();
      App.setArchivedQuestionIds(ids);
    } catch (error) {
      console.warn("[APROVADO] Não foi possível atualizar questões arquivadas:", error);
    }
  })();
}

function onConnectionState(state) {
  connection = state || null;
  const connected = Boolean(state && state.isWebSocketConnected);
  if (connected && !wasConnected) {
    if (account) {
      refreshArchivedIds();
      if (offlineSession) {
        void verifyCachedIdentity().then(() => {
          if (account && isConnected() && !syncInFlight) scheduleSync(250);
        });
      } else if (!syncInFlight) {
        scheduleSync(250);
      }
    } else if (runtime && runtime.getAuthState().isAuthenticated) {
      void establishAccount();
    }
  }
  wasConnected = connected;
  updateHeader();
}

function maybeAutoPromptMigration() {
  if (!account || promptShownThisPage || dialogMode || !isConnected()) return;
  const info = migrationEligibility();
  if (!info.eligible) return;
  const dismissed = promptDismissals()[account.userId] || 0;
  if (info.count <= dismissed) return;
  promptShownThisPage = true;
  openMigrationDialog();
}

async function bootstrap() {
  if (!App || !authCard) return;
  if (window.__APROVADO_CLOUD_STARTED__) return;
  window.__APROVADO_CLOUD_STARTED__ = true;
  booting = true;
  App.setAuthState("checking");

  const convexUrl =
    cloudConfig && typeof cloudConfig.convexUrl === "string" ? cloudConfig.convexUrl.trim() : "";
  if (!convexUrl) {
    booting = false;
    console.error("[APROVADO] convexUrl não está configurada em public/config.js.");
    showAuthUnavailable(
      "O serviço de autenticação não está configurado neste ambiente. O conteúdo permanece bloqueado até a configuração ser concluída.",
    );
    return;
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(convexUrl);
  } catch (error) {
    booting = false;
    console.error("[APROVADO] convexUrl inválida em public/config.js.");
    showAuthUnavailable("A configuração do serviço de autenticação é inválida neste ambiente.");
    return;
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    booting = false;
    console.error("[APROVADO] convexUrl deve usar http(s).");
    showAuthUnavailable("A configuração do serviço de autenticação é inválida neste ambiente.");
    return;
  }

  try {
    runtime = createCloudRuntime({ convexUrl });
    installHooks();
    ensureDialog();
    updateHeader();
    setAuthLoading("Verificando sua sessão…");
    await runtime.init();
    runtime.subscribeAuth((snapshot) => {
      if (snapshot.isLoading) return;
      if (booting) return;
      void onAuthSnapshot(snapshot);
    });
    const initialSnapshot = runtime.getAuthState();
    await handleInitialAuth(initialSnapshot);
    booting = false;
    const afterSnapshot = runtime.getAuthState();
    if (afterSnapshot.isAuthenticated !== initialSnapshot.isAuthenticated) {
      await onAuthSnapshot(afterSnapshot);
    }
    connection = runtime.connectionState();
    wasConnected = Boolean(connection && connection.isWebSocketConnected);
    runtime.subscribeConnectionState(onConnectionState);
    window.addEventListener("online", () => {
      if (account) {
        if (offlineSession) void verifyCachedIdentity();
        scheduleSync(200);
      } else if (runtime && runtime.getAuthState().isAuthenticated) {
        void establishAccount();
      }
    });
    window.addEventListener("offline", () => updateHeader());
    updateHeader();
  } catch (error) {
    booting = false;
    console.error("[APROVADO] Falha ao iniciar a autenticação:", error);
    showAuthConnectionError();
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    void bootstrap();
  });
} else {
  void bootstrap();
}
