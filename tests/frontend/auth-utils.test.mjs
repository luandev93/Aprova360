import assert from "node:assert/strict";
import test from "node:test";
import {
  authErrorMessage,
  CONNECTION_ERROR_MESSAGE,
  isValidEmail,
  MAX_EMAIL_LENGTH,
  MIN_PASSWORD_LENGTH,
  normalizeEmail,
  validateSignInInput,
  validateSignUpInput,
} from "../../frontend/auth-utils.js";

test("e-mail é normalizado como identificador da conta", () => {
  assert.equal(normalizeEmail("  Aluno@Exemplo.COM "), "aluno@exemplo.com");
  assert.equal(isValidEmail("aluno@exemplo.com"), true);
  assert.equal(isValidEmail("aluno@exemplo"), false);
  assert.equal(isValidEmail("aluno exemplo@exemplo.com"), false);
  assert.equal(isValidEmail(""), false);
  assert.equal(isValidEmail(`${"a".repeat(MAX_EMAIL_LENGTH - 12)}@exemplo.com`), true);
  assert.equal(isValidEmail(`${"a".repeat(MAX_EMAIL_LENGTH - 11)}@exemplo.com`), false);
});

test("login exige e-mail válido e senha preenchida", () => {
  assert.deepEqual(validateSignInInput({ email: " Aluno@Exemplo.com ", password: "senha" }).errors, {});
  const empty = validateSignInInput({ email: "", password: "" });
  assert.equal(empty.valid, false);
  assert.equal(empty.email, "");
  assert.match(empty.errors.email, /Informe seu e-mail/);
  assert.match(empty.errors.password, /Informe sua senha/);
  assert.equal(empty.errors.confirmPassword, undefined);

  const invalid = validateSignInInput({ email: "aluno@", password: "x" });
  assert.equal(invalid.errors.email, "Informe um e-mail válido.");
  assert.equal(invalid.errors.password, undefined);
});

test("cadastro valida confirmação e tamanho mínimo de senha", () => {
  const short = validateSignUpInput({
    email: "aluno@exemplo.com",
    password: "curta",
    confirmPassword: "curta",
  });
  assert.equal(short.valid, false);
  assert.match(short.errors.password, new RegExp(`pelo menos ${MIN_PASSWORD_LENGTH}`));
  assert.equal(short.errors.confirmPassword, undefined);

  const mismatch = validateSignUpInput({
    email: "aluno@exemplo.com",
    password: "SenhaSegura!2026",
    confirmPassword: "SenhaSegura!2027",
  });
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.errors.confirmPassword, "As senhas não coincidem.");

  const blank = validateSignUpInput({ email: "", password: "", confirmPassword: "" });
  assert.equal(blank.valid, false);
  assert.match(blank.errors.email, /Informe seu e-mail/);
  assert.equal(blank.errors.password, "Informe sua senha.");
  assert.equal(blank.errors.confirmPassword, "Confirme sua senha.");

  const trimmedPassword = validateSignUpInput({
    email: "aluno@exemplo.com",
    password: " SenhaSegura!2026 ",
    confirmPassword: " SenhaSegura!2026 ",
  });
  assert.equal(trimmedPassword.valid, false);
  assert.match(trimmedPassword.errors.password, /não pode começar nem terminar com espaço/);

  const ok = validateSignUpInput({
    email: " Aluno@Exemplo.com ",
    password: "SenhaSegura!2026",
    confirmPassword: "SenhaSegura!2026",
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.email, "aluno@exemplo.com");
});

test("mensagens de autenticação não revelam existência de conta", () => {
  assert.equal(authErrorMessage({ error: "USER_NOT_FOUND" }), "E-mail ou senha incorretos.");
  assert.equal(authErrorMessage({ error: "INVALID_CREDENTIALS" }), "E-mail ou senha incorretos.");
  assert.match(
    authErrorMessage({ error: "USERNAME_TAKEN" }),
    /Este e-mail já está cadastrado/,
  );
  assert.match(authErrorMessage({ error: "RATE_LIMITED", retryAfterMs: 2500 }), /3 segundos/);
  assert.match(authErrorMessage({ error: "PASSWORD_TOO_SHORT", minimumLength: 10 }), /10 caracteres/);
  assert.equal(authErrorMessage({ error: "NETWORK_ERROR" }), CONNECTION_ERROR_MESSAGE);
  assert.match(authErrorMessage(null), /Não foi possível concluir/);
});
