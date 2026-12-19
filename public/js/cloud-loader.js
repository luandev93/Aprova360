/*
 * O acesso ao APROVADO é obrigatório. O bundle de autenticação é sempre
 * carregado e é ele quem decide entre exibir a tela de login/cadastro ou o
 * conteúdo autenticado. Sem backend configurado, o próprio bundle mostra um
 * estado de indisponibilidade e nunca libera o conteúdo.
 */
(function () {
  "use strict";
  function fail() {
    var card = document.getElementById("auth-card");
    document.documentElement.dataset.auth = "unavailable";
    if (window.AprovadoApp && typeof window.AprovadoApp.setAuthState === "function") {
      window.AprovadoApp.setAuthState("unavailable");
    }
    if (!card) return;
    card.innerHTML = '<div class="auth-state auth-state-error" role="alert">' +
      '<p class="auth-state-kicker">ACESSO INDISPONÍVEL</p>' +
      '<h2>Não foi possível abrir o acesso.</h2>' +
      '<p>Verifique sua conexão e tente novamente. O conteúdo continua protegido enquanto o serviço de autenticação não responde.</p>' +
      '<button type="button" class="primary auth-retry" id="auth-retry">Tentar novamente</button>' +
      "</div>";
    var retry = card.querySelector("#auth-retry");
    if (retry) retry.addEventListener("click", function () { window.location.reload(); });
  }

  var script = document.createElement("script");
  script.src = "js/cloud.bundle.js";
  script.async = true;
  script.dataset.aprovadoCloud = "bundle";
  script.onerror = function () {
    console.error("[APROVADO] Não foi possível carregar a integração com a nuvem.");
    fail();
  };
  document.head.appendChild(script);
})();
