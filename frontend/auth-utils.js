/**
 * Validação e mensagens do acesso por e-mail e senha.
 *
 * O APROVADO usa o método username-password do Convex Auth v2 com o e-mail
 * como identificador da conta. O componente de username do Convex Auth
 * normaliza o identificador (minúsculas e NFC) e garante unicidade; não há
 * verificação por link de e-mail nesta versão.
 */
import { DEFAULT_MIN_PASSWORD_LENGTH } from "@convex-dev/auth/methods/username-password";

export const MIN_PASSWORD_LENGTH = DEFAULT_MIN_PASSWORD_LENGTH;
export const MAX_EMAIL_LENGTH = 100;
export const MAX_PASSWORD_LENGTH = 100;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeEmail(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function isValidEmail(value) {
  const email = normalizeEmail(value);
  return [...email].length <= MAX_EMAIL_LENGTH && EMAIL_RE.test(email);
}

function emailError(value) {
  const email = normalizeEmail(value);
  if (!email) return "Informe seu e-mail.";
  if ([...email].length > MAX_EMAIL_LENGTH) {
    return `O e-mail pode ter no máximo ${MAX_EMAIL_LENGTH} caracteres.`;
  }
  if (!EMAIL_RE.test(email)) return "Informe um e-mail válido.";
  return null;
}

function passwordError(value, { signup = false } = {}) {
  if (!value) return "Informe sua senha.";
  if (typeof value !== "string") return "Informe sua senha.";
  if ([...value].length > MAX_PASSWORD_LENGTH) {
    return `A senha pode ter no máximo ${MAX_PASSWORD_LENGTH} caracteres.`;
  }
  if (signup && /^\s|\s$/.test(value)) {
    return "A senha não pode começar nem terminar com espaço.";
  }
  if (signup && [...value].length < MIN_PASSWORD_LENGTH) {
    return `A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`;
  }
  return null;
}

export function validateSignInInput({ email, password }) {
  const errors = {};
  const cleanEmail = normalizeEmail(email);
  const eError = emailError(email);
  if (eError) errors.email = eError;
  const pError = passwordError(password);
  if (pError) errors.password = pError;
  return {
    email: cleanEmail,
    password: password || "",
    errors,
    valid: Object.keys(errors).length === 0,
  };
}

export function validateSignUpInput({ email, password, confirmPassword }) {
  const errors = {};
  const cleanEmail = normalizeEmail(email);
  const eError = emailError(email);
  if (eError) errors.email = eError;
  const pError = passwordError(password, { signup: true });
  if (pError) errors.password = pError;
  if (!confirmPassword) {
    errors.confirmPassword = "Confirme sua senha.";
  } else if (confirmPassword !== password) {
    errors.confirmPassword = "As senhas não coincidem.";
  }
  return {
    email: cleanEmail,
    password: password || "",
    confirmPassword: confirmPassword || "",
    errors,
    valid: Object.keys(errors).length === 0,
  };
}

export const CONNECTION_ERROR_MESSAGE =
  "Não foi possível conectar ao servidor. Verifique sua internet e tente novamente.";

/**
 * Converte erros do método de autenticação em mensagens exibíveis.
 * Credenciais inválidas e conta inexistente recebem a mesma mensagem para não
 * revelar quais e-mails possuem conta.
 */
export function authErrorMessage(userError) {
  const code = userError?.error || userError?.data?.code || userError?.code;
  if (!code) return "Não foi possível concluir a operação.";
  switch (code) {
    case "USER_NOT_FOUND":
    case "INVALID_CREDENTIALS":
      return "E-mail ou senha incorretos.";
    case "RATE_LIMITED": {
      const retryAfterMs = Number(userError.retryAfterMs) || 1000;
      return `Muitas tentativas. Tente novamente em ${Math.ceil(retryAfterMs / 1000)} segundos.`;
    }
    case "PASSWORD_TOO_SHORT":
      return `A senha precisa ter pelo menos ${Number(userError.minimumLength) || MIN_PASSWORD_LENGTH} caracteres.`;
    case "PASSWORD_TOO_LONG":
      return `A senha pode ter no máximo ${Number(userError.maximumLength) || MAX_PASSWORD_LENGTH} caracteres.`;
    case "PASSWORD_HAS_SURROUNDING_WHITESPACE":
      return "A senha não pode começar nem terminar com espaço.";
    case "PASSWORD_TOO_COMMON":
      return "Essa senha é muito comum. Escolha uma senha diferente.";
    case "USERNAME_TAKEN":
      return "Este e-mail já está cadastrado. Entre com sua conta ou use outro e-mail.";
    case "USERNAME_TOO_SHORT":
      return "O e-mail informado é muito curto.";
    case "USERNAME_TOO_LONG":
      return `O e-mail pode ter no máximo ${MAX_EMAIL_LENGTH} caracteres.`;
    case "USERNAME_HAS_SURROUNDING_WHITESPACE":
      return "O e-mail não pode começar nem terminar com espaço.";
    case "USERNAME_HAS_INVALID_CHARACTERS":
      return "O e-mail contém caracteres inválidos.";
    case "NETWORK_ERROR":
      return CONNECTION_ERROR_MESSAGE;
    case "OTHER_ERROR":
    default:
      return "Não foi possível concluir agora. Tente novamente.";
  }
}
