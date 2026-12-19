import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PUBLIC = path.join(ROOT, "public");
const require = createRequire(import.meta.url);
const AXE_SOURCE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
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
  throw new Error(
    "Nenhum navegador Chromium encontrado. Defina BROWSER_PATH para rodar os testes de navegador.",
  );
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
const CONFIG_JS = 'window.APROVADO_CLOUD_CONFIG = { convexUrl: "http://127.0.0.1:65534" };';

let server;
let baseUrl;
let browser;

before(async () => {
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
  browser = await chromium.launch({ executablePath: BROWSER_PATH, headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function newPage({ offline = false } = {}) {
  const context = await browser.newContext({
    serviceWorkers: "block",
    viewport: { width: 1280, height: 900 },
  });
  await context.route("https://fonts.googleapis.com/**", (route) => route.abort());
  await context.route("https://fonts.gstatic.com/**", (route) => route.abort());
  await context.route("**/config.js", (route) =>
    route.fulfill({ status: 200, contentType: "application/javascript", body: CONFIG_JS }),
  );
  const page = await context.newPage();
  const requestedData = [];
  page.on("request", (request) => {
    if (request.url().includes("/aprovado/data/")) requestedData.push(request.url());
  });
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#auth-form");
  if (offline) await context.setOffline(true);
  return { context, page, requestedData };
}

async function axe(page) {
  await page.addScriptTag({ content: AXE_SOURCE });
  return await page.evaluate(async () => {
    return await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
    });
  });
}

function seriousOrCritical(result) {
  return result.violations
    .filter((violation) => ["serious", "critical"].includes(violation.impact))
    .flatMap((violation) =>
      violation.nodes.map((node) => ({ id: violation.id, target: node.target.join(" ") })),
    );
}

test("visitante vê a tela de login antes de qualquer conteúdo", async () => {
  const { context, page, requestedData } = await newPage();
  assert.equal(await page.title(), "APROVADO — sua aprovação começa aqui");
  assert.match(await page.locator(".auth-visual h1").innerText(), /Sua próxima/);
  assert.equal(await page.locator(".auth-brand img").evaluate((image) => image.complete && image.naturalWidth > 0), true);
  assert.equal(await page.locator("#auth-form").getAttribute("data-mode"), "signin");
  assert.equal(await page.locator('label[for="auth-email"]').innerText(), "E-mail");
  assert.equal(await page.locator('label[for="auth-password"]').innerText(), "Senha");
  assert.equal(await page.locator("#auth-submit").innerText(), "Entrar");
  assert.equal(await page.locator("#auth-switch").innerText(), "Criar conta");
  assert.equal(await page.locator("#auth-password-toggle").innerText(), "Mostrar");
  assert.equal(await page.locator("#conteudo").isVisible(), false);
  assert.equal(await page.locator(".top").isVisible(), false);
  assert.equal(await page.locator(".brand-hero").count(), 0);
  assert.equal(await page.locator(".qcard").count(), 0);
  assert.equal(await page.locator("#cloud-account-button").isVisible().catch(() => false), false);
  assert.deepEqual(requestedData, []);
  await context.close();
});

test("validação de campos, mostrar/ocultar senha e cadastro funcionam na interface", async () => {
  const { context, page } = await newPage();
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

  await page.locator("#auth-password-toggle").click();
  assert.equal(await page.locator("#auth-password").getAttribute("type"), "text");
  assert.equal(await page.locator("#auth-password-toggle").innerText(), "Ocultar");
  assert.equal(await page.locator("#auth-password-toggle").getAttribute("aria-pressed"), "true");
  await page.locator("#auth-password-toggle").click();
  assert.equal(await page.locator("#auth-password").getAttribute("type"), "password");

  await page.locator("#auth-switch").click();
  await page.waitForSelector('#auth-form[data-mode="signup"]');
  assert.equal(await page.locator("#auth-form input").count(), 3);
  assert.equal(await page.locator("#auth-name").count(), 0);
  assert.equal(await page.locator('label[for="auth-password-confirm"]').innerText(), "Confirmar senha");
  assert.match(await page.locator("#auth-password-hint").innerText(), /10 caracteres/);

  await page.locator("#auth-email").fill("invalido@");
  await page.locator("#auth-password").fill("curta");
  await page.locator("#auth-password-confirm").fill("diferente");
  await page.locator("#auth-submit").click();
  await page.waitForFunction(
    () => document.querySelector("#auth-email-error")?.textContent === "Informe um e-mail válido.",
  );
  assert.match(await page.locator("#auth-password-error").innerText(), /pelo menos 10 caracteres/);
  assert.equal(await page.locator("#auth-password-confirm-error").innerText(), "As senhas não coincidem.");
  assert.equal(await page.locator("#auth-password-confirm").getAttribute("type"), "password");
  await context.close();
});

test("login e cadastro são responsivos de 360px a 1440px", async () => {
  const { context, page } = await newPage();
  for (const viewport of [
    { width: 360, height: 800 },
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1280, height: 900 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(80);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      bodyScrollWidth: document.body.scrollWidth,
    }));
    assert.ok(
      overflow.scrollWidth <= overflow.innerWidth + 1,
      `overflow horizontal no login em ${viewport.width}px: ${JSON.stringify(overflow)}`,
    );
    const formBox = await page.locator("#auth-form").boundingBox();
    assert.ok(formBox && formBox.x >= 0 && formBox.x + formBox.width <= viewport.width + 1, "formulário fora da viewport");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#auth-switch").click();
  await page.waitForSelector('#auth-form[data-mode="signup"]');
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(overflow.scrollWidth <= overflow.innerWidth + 1, "overflow horizontal no cadastro em 390px");
  const signupForm = await page.locator("#auth-form").boundingBox();
  assert.ok(signupForm && signupForm.x >= 0 && signupForm.x + signupForm.width <= 391, "cadastro fora da viewport");
  await context.close();
});

test("axe-core não encontra violações sérias no login nem no cadastro", async () => {
  const { context, page } = await newPage();
  const login = await axe(page);
  assert.deepEqual(seriousOrCritical(login), [], "violações sérias/críticas no login");
  await page.locator("#auth-switch").click();
  await page.waitForSelector('#auth-form[data-mode="signup"]');
  const signup = await axe(page);
  assert.deepEqual(seriousOrCritical(signup), [], "violações sérias/críticas no cadastro");
  await context.close();
});

test("erro de conexão é apresentado sem liberar o conteúdo", async () => {
  const { context, page } = await newPage({ offline: true });
  await page.waitForFunction(() => navigator.onLine === false);
  await page.locator("#auth-email").fill("aluno@exemplo.com");
  await page.locator("#auth-password").fill("SenhaLocal!2026");
  await page.locator("#auth-submit").click();
  await page.waitForFunction(
    () => /Não foi possível conectar ao servidor/.test(document.querySelector("#auth-error")?.textContent || ""),
    null,
    { timeout: 10000 },
  );
  assert.equal(await page.locator("#auth-submit").innerText(), "Entrar");
  assert.equal(await page.locator("#auth-submit").isEnabled(), true);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.auth), "signed-out");
  assert.equal(await page.locator("#conteudo").isVisible(), false);
  assert.equal(await page.locator(".brand-hero").count(), 0);
  await context.close();
});
