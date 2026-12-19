#!/usr/bin/env node
/**
 * E2E real da nuvem (Convex Auth + sincronização individual) no navegador.
 *
 * Pré-requisitos:
 *   1. `npx convex dev` ativo (deployment local anônimo);
 *   2. `npm run cloud:seed:questions` executado.
 *
 * O servidor de teste entrega um config.js apontando para o deployment local.
 * O teste cobre o acesso obrigatório: visitante sem sessão, cadastro por
 * e-mail, login, senha errada, logout, sessão persistida, isolamento entre
 * contas, fila offline, reload offline com service worker e uso no celular.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { ConvexHttpClient } from "convex/browser";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = path.join(ROOT, "public");
const require = createRequire(import.meta.url);
const AXE_SOURCE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
process.loadEnvFile(path.join(ROOT, ".env.local"));
const CONVEX_URL = process.env.CONVEX_URL;
const PASSWORD = "SenhaLocal!2026";
const BASELINE_CONTRAST = new Set(["#brand-date", ".brand-data-note"]);

if (!CONVEX_URL) {
  console.error("CONVEX_URL ausente. Inicie `npx convex dev` antes do teste E2E.");
  process.exit(1);
}
const parsed = new URL(CONVEX_URL);
if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) {
  console.error(`Este teste é somente para deployment local; URL recebida: ${CONVEX_URL}`);
  process.exit(1);
}

const BROWSER_PATH = [
  process.env.BROWSER_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((candidate) => candidate && existsSync(candidate));
if (!BROWSER_PATH) {
  console.error("Nenhum navegador Chromium encontrado. Defina BROWSER_PATH.");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};
const TEST_CONFIG = `window.APROVADO_CLOUD_CONFIG = { convexUrl: ${JSON.stringify(CONVEX_URL)} };\n`;

let server;
let baseUrl;
let browser;
let context;
let page;
let mobileContext;
let mobilePage;
const errors = [];
const requestedDataBeforeAuth = [];
const startedAt = Date.now();
const suffix = startedAt.toString(36) + Math.floor(Math.random() * 1296).toString(36);
const emailA = `e2e${suffix}a@example.com`;
const emailB = `e2e${suffix}b@example.com`;
const emailC = `e2e${suffix}c@example.com`;

async function step(name, fn) {
  const before = Date.now();
  try {
    await fn();
    console.log(`  ok  ${name} (${Date.now() - before} ms)`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    throw error;
  }
}

function trackErrors(target) {
  target.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
}

async function startServer() {
  server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const prefix = "/aprovado/";
    if (url.pathname === "/" || url.pathname === "/aprovado") {
      response.writeHead(302, { Location: prefix }).end();
      return;
    }
    if (!url.pathname.startsWith(prefix)) {
      response.writeHead(404).end("not found");
      return;
    }
    const relative = decodeURIComponent(url.pathname.slice(prefix.length)) || "index.html";
    if (relative === "config.js") {
      response.writeHead(200, {
        "Content-Type": MIME[".js"],
        "Cache-Control": "no-cache",
      });
      response.end(TEST_CONFIG);
      return;
    }
    const file = path.resolve(PUBLIC, relative);
    if (!file.startsWith(PUBLIC) || !existsSync(file) || statSync(file).isDirectory()) {
      response.writeHead(404).end("not found");
      return;
    }
    response.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    response.end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/aprovado/`;
}

async function pageStateHash(target, hash) {
  await target.evaluate((next) => {
    location.hash = next;
  }, hash);
}

async function waitForLoginForm(target = page) {
  await target.waitForFunction(
    () =>
      document.documentElement.dataset.auth === "signed-out" &&
      Boolean(document.querySelector('#auth-form[data-mode="signin"]')),
    null,
    { timeout: 30000 },
  );
}

async function waitForSignupForm(target = page) {
  await target.waitForFunction(
    () =>
      document.documentElement.dataset.auth === "signed-out" &&
      Boolean(document.querySelector('#auth-form[data-mode="signup"]')),
    null,
    { timeout: 15000 },
  );
}

async function waitForSignedIn(target = page, selector = ".brand-hero") {
  await target.waitForFunction(
    () => document.documentElement.dataset.auth === "signed-in",
    null,
    { timeout: 30000 },
  );
  await target.waitForSelector(selector, { timeout: 30000 });
}

async function waitForHeaderIncludes(text, target = page, timeout = 30000) {
  await target.waitForFunction(
    (expected) =>
      (document.querySelector("#cloud-account-button")?.getAttribute("aria-label") || "").includes(expected),
    text,
    { timeout },
  );
}

async function waitForSync(target = page, timeout = 30000) {
  await waitForHeaderIncludes("Sincronizado", target, timeout);
}

async function waitForConnectionLoss(target = page) {
  await target.waitForFunction(
    () => {
      const label = document.querySelector("#cloud-account-button")?.getAttribute("aria-label") || "";
      return /Sem conexão|Conectando/.test(label);
    },
    null,
    { timeout: 20000 },
  );
}

async function waitForSignupAndContent(email) {
  await waitForSignedIn(page);
  await waitForHeaderIncludes(email);
  await waitForSync();
}

async function switchToSignup(target = page) {
  await waitForLoginForm(target);
  await target.locator("#auth-switch").click();
  await waitForSignupForm(target);
}

async function switchToSignIn(target = page) {
  if (await target.locator('#auth-form[data-mode="signup"]').count()) {
    await target.locator("#auth-switch").click();
  }
  await waitForLoginForm(target);
}

async function fillSignup(target, email, password) {
  await target.locator("#auth-email").fill(email);
  await target.locator("#auth-password").fill(password);
  await target.locator("#auth-password-confirm").fill(password);
}

async function fillLogin(target, email, password) {
  await target.locator("#auth-email").fill(email);
  await target.locator("#auth-password").fill(password);
}

async function logoutViaUi(target = page) {
  // Evita o confirm() de "há alterações pendentes": o teste sempre encerra a
  // sessão depois de a fila local ter sido confirmada pelo servidor.
  await waitForSync(target, 30000);
  await target.locator("#cloud-account-button").click();
  await target.waitForSelector("#cloud-sign-out", { timeout: 15000 });
  await target.locator("#cloud-sign-out").click();
  await waitForLoginForm(target);
}

async function waitServerState(email, check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const anon = new ConvexHttpClient(CONVEX_URL);
      const result = await anon.mutation("auth:signInWithUsernamePassword", {
        username: email,
        password: PASSWORD,
      });
      if (result.status === "complete") {
        const client = new ConvexHttpClient(CONVEX_URL, { auth: result.tokens.accessToken });
        const answers = [];
        let cursor = null;
        let preferences = null;
        let studyState = null;
        for (let index = 0; index < 20; index += 1) {
          const state = await client.query("progress:getMyState", {
            paginationOpts: { numItems: 100, cursor },
          });
          answers.push(...state.answers.page);
          preferences = state.preferences || preferences;
          studyState = state.studyState || studyState;
          if (state.answers.isDone || !state.answers.continueCursor) break;
          cursor = state.answers.continueCursor;
        }
        last = { answers, preferences, studyState };
        if (check(last)) return last;
      }
    } catch (error) {
      last = { error: String(error) };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Tempo esgotado aguardando estado do servidor: ${JSON.stringify(last)}`);
}

async function noHorizontalOverflow(target, label) {
  const metrics = await target.evaluate(() => {
    const doc = document.documentElement;
    return {
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      bodyScrollWidth: document.body.scrollWidth,
    };
  });
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `overflow horizontal em ${label}: ${JSON.stringify(metrics)}`,
  );
}

async function axeInScope(target, selector) {
  await target.addStyleTag({
    content: "*,*::before,*::after{animation:none!important;transition:none!important;}",
  });
  await target.addScriptTag({ content: AXE_SOURCE });
  const result = await target.evaluate(async (scopeSelector) => {
    const scope = document.querySelector(scopeSelector);
    return await window.axe.run(scope || document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
    });
  }, selector);
  const unexpected = result.violations
    .filter((violation) => ["serious", "critical"].includes(violation.impact))
    .flatMap((violation) =>
      violation.nodes
        .map((node) => ({ id: violation.id, target: node.target.join(" ") }))
        .filter(
          (node) =>
            !(violation.id === "color-contrast" && BASELINE_CONTRAST.has(node.target)),
        ),
    );
  assert.deepEqual(unexpected, [], `violações de acessibilidade em ${selector}`);
}

async function main() {
  await startServer();
  browser = await chromium.launch({ executablePath: BROWSER_PATH, headless: true });
  context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    window.__aprovadoTestSockets = [];
    window.WebSocket = class TestWebSocket extends NativeWebSocket {
      constructor(...args) {
        super(...args);
        window.__aprovadoTestSockets.push(this);
      }
    };
  });
  page = await context.newPage();
  trackErrors(page);
  page.on("request", (request) => {
    if (request.url().includes("/aprovado/data/")) requestedDataBeforeAuth.push(request.url());
  });

  console.log("E2E da nuvem — deployment local:", CONVEX_URL);
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await waitForLoginForm();

  await step("visitante recebe somente login/cadastro, sem conteúdo nem dados", async () => {
    assert.equal(await page.title(), "APROVADO — sua aprovação começa aqui");
    assert.equal(await page.locator("#auth-form").getAttribute("data-mode"), "signin");
    assert.equal(await page.locator("#auth-email").count(), 1);
    assert.equal(await page.locator("#auth-password").count(), 1);
    assert.equal(await page.locator("#auth-submit").innerText(), "Entrar");
    assert.equal(await page.locator("#auth-switch").innerText(), "Criar conta");
    assert.equal(await page.locator("#auth-password").getAttribute("type"), "password");
    assert.equal(await page.locator("#auth-screen .auth-brand img").evaluate((img) => img.complete && img.naturalWidth > 0), true);
    assert.equal(await page.locator("#auth-screen").isVisible(), true);
    assert.equal(await page.locator("#conteudo").isVisible(), false);
    assert.equal(await page.locator(".brand-hero").count(), 0);
    assert.equal(await page.locator(".subject-grid .card").count(), 0);
    assert.equal(await page.locator(".top").isVisible(), false);
    assert.equal(requestedDataBeforeAuth.length, 0, `dados pedidos antes do login: ${requestedDataBeforeAuth.join(", ")}`);
    await pageStateHash(page, "#/farmacia/00/1");
    await page.waitForTimeout(300);
    assert.equal(await page.locator(".qcard").count(), 0);
    assert.equal(await page.locator("#auth-form").count(), 1);
    await pageStateHash(page, "#/");
    await axeInScope(page, "#auth-screen");
  });

  await step("validação de campos, mostrar/ocultar senha e alternância para cadastro", async () => {
    await page.locator("#auth-submit").click();
    await page.waitForFunction(() => !document.querySelector("#auth-email-error")?.hidden);
    assert.equal(await page.locator("#auth-email-error").innerText(), "Informe seu e-mail.");
    assert.equal(await page.locator("#auth-password-error").innerText(), "Informe sua senha.");
    assert.equal(await page.locator("#auth-email").getAttribute("aria-invalid"), "true");

    await page.locator("#auth-email").fill("invalido");
    await page.locator("#auth-password").fill("SenhaLocal!2026");
    await page.locator("#auth-submit").click();
    await page.waitForFunction(
      () => document.querySelector("#auth-email-error")?.textContent === "Informe um e-mail válido.",
    );
    assert.equal(await page.locator("#auth-password-error").isVisible(), false);

    await page.locator("#auth-password").fill("SenhaLocal!2026");
    await page.locator("#auth-password-toggle").click();
    assert.equal(await page.locator("#auth-password").getAttribute("type"), "text");
    assert.equal(await page.locator("#auth-password-toggle").innerText(), "Ocultar");
    await page.locator("#auth-password-toggle").click();
    assert.equal(await page.locator("#auth-password").getAttribute("type"), "password");

    await page.locator("#auth-switch").click();
    await waitForSignupForm();
    assert.equal(await page.locator("#auth-form input").count(), 3);
    assert.equal(await page.locator("#auth-name").count(), 0);
    assert.equal(await page.locator('label[for="auth-email"]').innerText(), "E-mail");
    assert.equal(await page.locator('label[for="auth-password-confirm"]').innerText(), "Confirmar senha");
    assert.match(await page.locator("#auth-password-hint").innerText(), /10 caracteres/);
    await axeInScope(page, "#auth-screen");

    await page.locator("#auth-email").fill("invalido");
    await page.locator("#auth-password").fill("curta");
    await page.locator("#auth-password-confirm").fill("diferente");
    await page.locator("#auth-submit").click();
    await page.waitForFunction(
      () => document.querySelector("#auth-email-error")?.textContent === "Informe um e-mail válido.",
    );
    assert.match(await page.locator("#auth-password-error").innerText(), /pelo menos 10 caracteres/);
    assert.equal(await page.locator("#auth-password-confirm-error").innerText(), "As senhas não coincidem.");
  });

  await step("cadastro por e-mail retorna autenticado e sessão persiste no reload", async () => {
    await fillSignup(page, emailA, PASSWORD);
    await page.locator("#auth-submit").click();
    await waitForSignedIn(page);
    await waitForHeaderIncludes(emailA);
    await waitForSync();
    assert.equal(await page.locator("#auth-screen").isVisible(), false);

    await pageStateHash(page, "#/farmacia/00/1");
    await page.waitForSelector(".qcard .opt");
    await page.locator('.qcard .opt[data-choice="E"]').click();
    await page.waitForSelector(".result #result-title");
    assert.equal(await page.locator("#result-title").innerText(), "Certa");
    await waitForSync(page);

    await pageStateHash(page, "#/farmacia/00/2");
    await page.waitForSelector(".qcard .opt");
    await page.locator('.qcard .opt[data-choice="D"]').click();
    await page.waitForSelector(".result #result-title");
    assert.equal(await page.locator("#result-title").innerText(), "Certa");
    await waitForSync(page);

    const localAccount = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((item) => item.startsWith("aprovado-account-v1:"));
      return key ? JSON.parse(localStorage.getItem(key) || "{}") : null;
    });
    assert.equal(localAccount?.answers?.["farmacia:00:1"]?.choice, "E");
    assert.equal(localAccount?.answers?.["farmacia:00:2"]?.choice, "D");

    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForSignedIn(page, ".qcard");
    await page.waitForSelector(".result #result-title");
    assert.equal(await page.locator("#result-title").innerText(), "Certa");
    await waitForHeaderIncludes(emailA);
    await waitForSync();
    assert.equal(await page.locator("#auth-form").isVisible(), false);
    assert.equal(await page.locator("#auth-screen").isVisible(), false);
  });

  await step("logout encerra a sessão e volta ao login sem conteúdo", async () => {
    await logoutViaUi();
    assert.equal(await page.locator(".brand-hero").count(), 0);
    assert.equal(await page.locator(".qcard").count(), 0);
    assert.equal(await page.locator("#conteudo").isVisible(), false);
    assert.equal(await page.locator(".top").isVisible(), false);
    assert.equal(await page.locator("#auth-form").isVisible(), true);
    assert.equal(await page.evaluate(() => location.hash), "#/");
    const authKeys = await page.evaluate(() =>
      Object.keys(localStorage).filter(
        (key) => key.startsWith("__convexAuthJWT") || key.startsWith("__convexAuthRefreshToken"),
      ),
    );
    assert.deepEqual(authKeys, []);
  });

  await step("mensagens de credenciais inválidas e de e-mail já cadastrado", async () => {
    await fillLogin(page, emailA, "SenhaErrada!2026");
    await page.locator("#auth-submit").click();
    await page.waitForFunction(
      () => document.querySelector("#auth-error")?.textContent === "E-mail ou senha incorretos.",
      null,
      { timeout: 20000 },
    );
    assert.equal(await page.locator("#auth-submit").innerText(), "Entrar");
    assert.equal(await page.locator("#auth-submit").isEnabled(), true);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.auth), "signed-out");

    await page.locator("#auth-switch").click();
    await waitForSignupForm();
    await fillSignup(page, emailA, PASSWORD);
    await page.locator("#auth-submit").click();
    await page.waitForFunction(
      () => /Este e-mail já está cadastrado/.test(document.querySelector("#auth-error")?.textContent || ""),
      null,
      { timeout: 20000 },
    );
    assert.equal(await page.evaluate(() => document.documentElement.dataset.auth), "signed-out");
    await switchToSignIn();
  });

  await step("login correto recupera o progresso persistido", async () => {
    await page.evaluate(() => {
      window.__authBusyStates = [];
      const button = document.querySelector("#auth-submit");
      if (!button) return;
      const observer = new MutationObserver(() => {
        window.__authBusyStates.push({ disabled: button.disabled, text: button.textContent });
      });
      observer.observe(button, { attributes: true, childList: true, subtree: true, characterData: true });
    });
    await fillLogin(page, emailA, PASSWORD);
    await page.locator("#auth-submit").click();
    await waitForSignedIn(page);
    await waitForHeaderIncludes(emailA);
    await waitForSync();
    const busyStates = await page.evaluate(() => window.__authBusyStates || []);
    assert.ok(
      busyStates.some((state) => state.disabled && /Entrando/.test(state.text || "")),
      "o botão deve exibir o estado de carregamento durante o login",
    );
    const archiveProbe = await page.evaluate(() => {
      try {
        const before = window.AprovadoApp.getArchivedQuestionIds();
        window.AprovadoApp.setArchivedQuestionIds(["farmacia:00:3"]);
        const applied = window.AprovadoApp.getArchivedQuestionIds();
        window.AprovadoApp.setArchivedQuestionIds(before);
        return applied.includes("farmacia:00:3");
      } catch (error) {
        return String(error);
      }
    });
    assert.equal(archiveProbe, true, "setArchivedQuestionIds não deve lançar ReferenceError");
    await page.waitForSelector(".brand-hero");
    await pageStateHash(page, "#/farmacia/00/1");
    await page.waitForSelector(".qcard .result #result-title");
    assert.equal(await page.locator("#result-title").innerText(), "Certa");
    await pageStateHash(page, "#/farmacia/00/2");
    await page.waitForSelector(".qcard .result #result-title");
    assert.equal(await page.locator("#result-title").innerText(), "Certa");
    await logoutViaUi();
  });

  await step("segunda conta não herda o progresso da primeira", async () => {
    await switchToSignup();
    await fillSignup(page, emailB, PASSWORD);
    await page.locator("#auth-submit").click();
    await waitForSignupAndContent(emailB);
    assert.equal(await page.locator(".resume-card").count(), 0);
    const statValues = await page.locator(".brand-stats .stat b").allInnerTexts();
    assert.deepEqual(statValues, ["0", "—", "0"]);
    const stateB = await waitServerState(emailB, (state) => state.answers.length === 0);
    assert.equal(stateB.answers.length, 0);
    await pageStateHash(page, "#/farmacia/00/1");
    await page.waitForSelector(".qcard .opt");
    assert.equal(await page.locator(".qcard .result").count(), 0);
    const localAccount = await page.evaluate(() => {
      const key = window.AprovadoApp?.getStorageKey?.();
      return key ? JSON.parse(localStorage.getItem(key) || "{}") : null;
    });
    assert.equal(Object.keys(localAccount?.answers || {}).length, 0);
    await logoutViaUi();
  });

  await step("primeira conta continua isolada e recupera o progresso na nuvem", async () => {
    await switchToSignIn();
    await fillLogin(page, emailA, PASSWORD);
    await page.locator("#auth-submit").click();
    await waitForSignedIn(page);
    await waitForHeaderIncludes(emailA);
    await waitForSync();
    await pageStateHash(page, "#/farmacia/00/2");
    await page.waitForSelector(".qcard .result #result-title");
    assert.equal(await page.locator("#result-title").innerText(), "Certa");
    const stateA = await waitServerState(emailA, (state) => state.answers.length >= 2);
    assert.equal(stateA.answers.length, 2);
    assert.ok(stateA.answers.some((answer) => answer.questionId === "farmacia:00:1" && answer.correct === true));
    assert.ok(stateA.answers.some((answer) => answer.questionId === "farmacia:00:2" && answer.correct === true));
  });

  await step("respostas offline entram na fila e sincronizam ao reconectar", async () => {
    await waitForSync(page);
    await pageStateHash(page, "#/farmacia/00/3");
    await page.waitForSelector(".qcard .opt");
    await context.setOffline(true);
    await page.evaluate(() => {
      for (const socket of window.__aprovadoTestSockets || []) {
        try {
          socket.close();
        } catch (error) {}
      }
    });
    await waitForConnectionLoss();
    await page.locator('.qcard .opt[data-choice="D"]').click();
    await page.waitForSelector(".result #result-title");
    assert.equal(await page.locator("#result-title").innerText(), "Certa");
    const queued = await page.evaluate(() => {
      const keys = Object.keys(localStorage).filter((key) => key.startsWith("aprovado-cloud-outbox-v1:"));
      return keys.some((key) => JSON.parse(localStorage.getItem(key) || "{}").ops?.some((op) => op.questionId === "farmacia:00:3"));
    });
    assert.equal(queued, true);
    await context.setOffline(false);
    await waitForSync(page, 45000);
    const stateA = await waitServerState(emailA, (state) =>
      state.answers.some((answer) => answer.questionId === "farmacia:00:3"),
    );
    assert.ok(stateA.answers.some((answer) => answer.questionId === "farmacia:00:3" && answer.correct === true));
  });

  await step("sessão revogada no servidor bloqueia o conteúdo até novo login", async () => {
    await waitForSync(page);
    const refreshToken = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((key) => key.startsWith("__convexAuthRefreshToken"));
      return key ? localStorage.getItem(key) : null;
    });
    assert.ok(refreshToken, "a sessão ativa deveria ter refresh token");
    await new ConvexHttpClient(CONVEX_URL).mutation("auth:signOut", { refreshToken });
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForLoginForm(page, 30000);
    assert.equal(await page.locator("#conteudo").isVisible(), false);
    assert.equal(await page.locator(".brand-hero").count(), 0);
    assert.equal(await page.locator(".qcard").count(), 0);
    const remainingTokens = await page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.startsWith("__convexAuth")),
    );
    assert.deepEqual(remainingTokens, []);
  });

  await step("celular: cadastro, sessão e reload offline com service worker", async () => {
    mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
      locale: "pt-BR",
      serviceWorkers: "allow",
    });
    mobilePage = await mobileContext.newPage();
    trackErrors(mobilePage);
    await mobilePage.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await waitForLoginForm(mobilePage);
    await noHorizontalOverflow(mobilePage, "login 390px");
    await mobilePage.setViewportSize({ width: 360, height: 800 });
    await mobilePage.waitForTimeout(200);
    await noHorizontalOverflow(mobilePage, "login 360px");
    await mobilePage.setViewportSize({ width: 390, height: 844 });
    await mobilePage.waitForTimeout(200);

    await switchToSignup(mobilePage);
    await fillSignup(mobilePage, emailC, PASSWORD);
    await mobilePage.locator("#auth-submit").tap();
    await waitForSignedIn(mobilePage);
    await waitForHeaderIncludes(emailC, mobilePage);
    await waitForSync(mobilePage);
    assert.equal(await mobilePage.title(), "APROVADO — sua aprovação começa aqui");
    assert.equal(await mobilePage.locator(".brand-hero").count(), 1);

    await mobilePage.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await mobilePage.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, {
      timeout: 30000,
    });
    await mobilePage.waitForFunction(
      async () => {
        const keys = (await caches.keys()).filter((key) => key.startsWith("aprova360-"));
        if (!keys.length) return false;
        const cache = await caches.open(keys[0]);
        return (await cache.keys()).length >= 100;
      },
      null,
      { timeout: 30000 },
    );
    await mobileContext.setOffline(true);
    await mobilePage.reload({ waitUntil: "domcontentloaded" });
    await mobilePage.waitForFunction(
      () => document.documentElement.dataset.auth === "signed-in",
      null,
      { timeout: 30000 },
    );
    await mobilePage.waitForSelector(".brand-hero", { timeout: 30000 });
    assert.equal(await mobilePage.locator(".subject-grid .card").count(), 5);
    assert.equal(await mobilePage.locator("#auth-form").isVisible(), false);
    await mobileContext.setOffline(false);
    await waitForHeaderIncludes(emailC, mobilePage, 45000);
    await waitForSync(mobilePage, 45000);
    await mobilePage.setViewportSize({ width: 360, height: 800 });
    await mobilePage.waitForTimeout(300);
    await noHorizontalOverflow(mobilePage, "conteúdo 360px");
    await mobilePage.setViewportSize({ width: 390, height: 844 });
    await mobilePage.waitForTimeout(200);

    await logoutViaUi(mobilePage);
    await switchToSignIn(mobilePage);
    await fillLogin(mobilePage, emailC, PASSWORD);
    await mobilePage.locator("#auth-submit").tap();
    await waitForSignedIn(mobilePage);
    await waitForHeaderIncludes(emailC, mobilePage);
  });
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  exitCode = 1;
  console.error("\nFalhou:", error?.stack || error);
} finally {
  if (exitCode !== 0 && page) {
    try {
      console.error("URL:", page.url());
      console.error("Estado:", await page.evaluate(() => ({
        auth: document.documentElement.dataset.auth,
        loginForm: Boolean(document.querySelector('#auth-form[data-mode="signin"]')),
        signupForm: Boolean(document.querySelector('#auth-form[data-mode="signup"]')),
        authTitle: document.querySelector("#auth-title")?.textContent || null,
        authError: document.querySelector("#auth-error")?.textContent || null,
        fieldErrors: [...document.querySelectorAll(".auth-field-error")].map((node) => node.textContent).filter(Boolean),
        header: document.querySelector("#cloud-account-button")?.getAttribute("aria-label") || null,
      })));
    } catch (error) {}
    try {
      console.error("Chaves locais:", await page.evaluate(() =>
        Object.keys(localStorage).filter((key) => !key.startsWith("__convexAuth")).sort(),
      ));
    } catch (error) {}
  }
  const unexpectedErrors = errors.filter(
    (message) => !/WebSocket|net::ERR_INTERNET_DISCONNECTED|net::ERR_NETWORK|Failed to load resource/i.test(message),
  );
  if (unexpectedErrors.length > 0) {
    console.error("Erros inesperados do navegador:");
    for (const message of unexpectedErrors.slice(0, 20)) console.error(" -", message);
    exitCode = 1;
  }
  if (mobileContext) await mobileContext.close().catch(() => {});
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (server) await new Promise((resolve) => server.close(resolve));
  console.log(`\nDuração: ${Math.round((Date.now() - startedAt) / 1000)}s`);
  process.exit(exitCode);
}
