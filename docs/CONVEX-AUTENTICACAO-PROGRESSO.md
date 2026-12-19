# APROVADO — autenticação, progresso individual e Convex

Estado: atualizado em 19/12/2026 para o **login obrigatório** na branch `feat/login-obrigatorio-email-2026-12`, a partir de `main`.
Histórico: este documento nasceu na preparação de 17/12/2026 (`feat/auth-convex-persistence-2026-12`, PR #10), já integrada. As decisões de autenticação e de sincronização continuam válidas, exceto onde esta atualização indicar o contrário.

> **Mudança principal de 19/12/2026:** o conteúdo deixou de ser acessível sem autenticação. `public/js/cloud-loader.js` agora sempre carrega o bundle de autenticação, `public/css/auth.css` é estático e, com `convexUrl` vazia, a tela informa serviço indisponível e mantém o conteúdo bloqueado. O e-mail é o identificador exibido ao usuário no método `username-password` existente; não foi implementada verificação de posse do e-mail.

## 1. Decisões arquiteturais

### 1.1 Frontend vanilla preservado

O site continua sendo HTML, CSS e JavaScript clássicos em `public/`, com service worker e publicação estática no GitHub Pages. Não houve migração para Next.js nem inclusão de React.

A integração de nuvem passou a ser obrigatória para acessar o app:

- `public/config.js` contém apenas `window.APROVADO_CLOUD_CONFIG.convexUrl`.
- Com `convexUrl` vazia, `public/js/cloud-loader.js` ainda injeta `js/cloud.bundle.js` e a tela de acesso informa que o serviço não está configurado; header e conteúdo permanecem bloqueados.
- Com URL configurada, o bundle registra o botão de conta e ativa login, sincronização e migração. `css/auth.css` é vinculado estaticamente desde `index.html` para evitar o flash do conteúdo.
- `frontend/` é a fonte ESM do bundle. `public/js/cloud.bundle.js` é gerado por `npm run cloud:build` e versionado para que o GitHub Pages continue estático.
- O código de nuvem não importa React: usa o `AuthClient` oficial e framework-agnóstico de `@convex-dev/auth/browser` e o `ConvexClient` de `convex/browser`. Os formulários de autenticação são HTML/JS nativos.

### 1.2 Autenticação real com Convex Auth v2

Método implementado: **e-mail + senha** na interface, usando os componentes oficiais `auth`, `authPassword` e `authUsername` e as mutações `signUpWithUsernamePassword` / `signInWithUsernamePassword` com o campo `username` recebendo o e-mail normalizado. O Convex Auth cuida de hash de senha (Argon2id no componente), limites de tentativas, sessões revogáveis, rotação de refresh token e unicidade do identificador. Nenhum segredo de terceiros é necessário.

- O frontend trata e valida o campo como e-mail (normalização, comprimento e confirmação de senha no cadastro). Não há verificação de link de e-mail nem redefinição de senha.
- O Convex valida os JWTs via `convex/auth.config.ts` (`convexAuthProvider()`).
- O backend nunca confia em um identificador de usuário vindo do argumento. `users:me` e todas as funções de dados chamam `getAuthUserId(ctx, components.auth)`.
- `users` guarda apenas dados aplicacionais (`role`, datas). O e-mail/identificador e a senha ficam nos componentes de autenticação; `users.me` devolve `email` (e não mais o antigo `username`) e o papel.
- `users.createUser` é uma mutação interna chamada pelo fluxo de cadastro. `users.setRole` é interna; não há rota pública de promoção a admin.
- A sessão do navegador fica no `localStorage` (namespace derivado da URL do deployment, via `AuthClient`). O acesso é protegido por HTTPS no deployment real; XSS continua sendo a fronteira de segurança do frontend estático.

Não foram implementados: OAuth, magic link, recuperação de senha, passkeys, MFA, exclusão de conta ou painel administrativo. Esses itens dependem de decisão do proprietário e, para OAuth, de credenciais de provedor (que não foram criadas).

### 1.3 Isolamento por usuário

- Todas as tabelas de dados de usuário carregam `userId` e índices que começam por ele.
- Todas as leituras/mutações públicas de progresso, preferências, histórico ou simulados derivam o usuário da sessão.
- Funções administrativas (`questions:archive`, `questions:restore`, `questions:archiveHistory`) exigem `role === "admin"`; usuários comuns recebem `FORBIDDEN`.
- Simulados pertencem a um único usuário. `getMine` retorna `null` para simulado alheio (sem revelar existência) e `submitAnswer`/`finish` falham com `SIMULATION_NOT_FOUND`.
- O teste real `npm run test:convex` cria duas contas e verifica que B não vê progresso, preferências, histórico ou simulados de A.
- O `userId` local usado para nomear caches do navegador é um identificador opaco devolvido pelo servidor; ele não é autorização. A autorização continua sendo feita no servidor a cada requisição.

### 1.4 Separação entre projeção atual e histórico

O frontend sempre mostrou uma única resposta atual por questão. Para preservar histórico sem mudar o comportamento visível:

- `answerAttempts` é append-only: cada resposta/revelação vira uma tentativa imutável, com `attemptKey` idempotente.
- `userQuestionProgress` é a projeção do estado atual por usuário/questão. É essa projeção que a interface lê.
- “Responder de novo” e “Zerar esta aula” **não apagam tentativas**. Eles desativam a projeção (`active=false`, `clearedAt`) e registram a limpeza.
- `userLessonStates` guarda o maior instante de limpeza por aula; tentativas antigas sincronizadas depois entram no histórico, mas não ressuscitam a projeção.
- `stateAt` na projeção é comparado com `answeredAt` para decidir se uma tentativa mais recente deve virar o estado atual.
- A app antiga exportava `answers` (uma resposta atual por questão). A migração gera uma tentativa com chave determinística `legacy:<questionId>:<at>` para cada resposta atual existente; reenviar é seguro.

### 1.5 Sincronização

O protocolo foi desenhado para ser idempotente, incremental e tolerante a queda de conexão.

1. O frontend mantém uma fila persistente por conta (`aprovado-cloud-outbox-v1:<userId>`) com operações ordenadas:
   - `attempt`: `{ kind, key, attemptKey, questionId, choice, revealed, answeredAt, source }`.
   - `clearQuestion` / `clearLesson`: limpam somente a projeção atual.
   - Preferências e ponto de retomada são enviados como snapshots, separados das tentativas.
2. Uma mutação em lote `progress:syncProgress` recebe até 100 operações. O servidor:
   - valida chaves e timestamps;
   - confere `attemptKey` por usuário e conta duplicatas;
   - obtém `questionId`, gabarito e alternativas no catálogo `questions` e **calcula o acerto no servidor**;
   - grava tentativas e atualiza a projeção respeitando `answeredAt`/`stateAt` e limpezas;
   - devolve `ackedOpKeys` somente depois de gravar.
3. O frontend só remove operações confirmadas. Se a resposta se perder, a fila é reenviada; o servidor reconhece as chaves e não duplica. Falha de rede mantém a fila e agenda nova tentativa.
4. O app registra tentativas locais com um `attemptId` (UUID) gerado no aparelho. Respostas antigas sem `attemptId` usam a chave determinística de migração.
5. Preferências e estado de retomada são enviados apenas quando mudam e comparados com o último snapshot sincronizado para evitar sincronizações desnecessárias.

Endpoints públicos:

- `progress:syncProgress` — lote de operações, preferências e estado de estudo.
- `progress:getMyState` — paginação (200 itens por página) da projeção atual, preferências e estado de estudo.
- `progress:getMyHistory` — últimas tentativas (máximo 100), útil para histórico/testes.
- `users:me` — identidade autenticada (email, id, papel); retorna `null` sem sessão.
- `questions:listArchived` — IDs arquivados, paginado e **autenticado**; sem sessão recebe `UNAUTHENTICATED`.
- `simulations:start`, `submitAnswer`, `finish`, `listMine`, `getMine` — histórico de simulados.
- `auth:...` — funções geradas pelo Convex Auth.

### 1.6 Migração e preservação do progresso local

- O modo convidado não é mais acessível na interface. O progresso local legado continua no mesmo formato (`porfarrev-progress-v1`) e é preservado para a migração.
- Na primeira entrada em uma conta, se houver progresso local e o dispositivo ainda não tiver sido associado a outra conta, o frontend oferece migração explícita. Nada é enviado sem a ação do usuário.
- A migração envia as respostas locais em lotes, com `source: "migration"`, e só grava o marcador local `aprovado-guest-claim-v1` **depois que o servidor confirma todos os lotes**. Falhas parciais não marcam a migração como concluída; reenviar é idempotente.
- O progresso local é preservado (não é apagado) e continua visível ao sair da conta.
- Preferências locais só são oferecidas à conta se ela ainda não tiver preferências salvas. O ponto de retomada local só é enviado se a conta ainda não tiver um.
- Cada conta usa seu próprio cache local (`aprovado-account-v1:<userId>`); outra conta no mesmo aparelho não herda respostas. O marcador de reivindicação do progresso de convidado impede que uma segunda conta importe automaticamente os dados da primeira.
- Enquanto autenticado, o cache por conta é a cópia de leitura/offline; o servidor é a fonte oficial. Ao reconectar, o app envia a fila e depois atualiza a projeção a partir de `getMyState`, sem sobrescrever alterações pendentes.
- Se a conta tiver dados mais novos que os locais, a projeção do servidor prevalece; as tentativas locais antigas permanecem no histórico. Isso está sinalizado no diálogo de migração.

Limitação atual: a importação de arquivo fica bloqueada quando há sessão autenticada. O modo convidado não é mais acessível; portanto, não há fluxo de importação pela interface. Uma futura operação de substituição atômica do progresso da conta deverá ser desenhada e testada à parte.

### 1.7 Política de questões e arquivamento

- O conteúdo pedagógico continua versionado em `public/data/` e é a fonte para a interface. A tabela `questions` é um catálogo derivado (metadados + gabarito + alternativas), reconstruível por `npm run cloud:seed:questions`.
- O arquivamento é lógico: `questionArchives` guarda status, `archivedAt`, `archivedBy` (usuário admin) e `archiveReason`; `questionArchiveEvents` guarda cada evento de arquivamento/restauração com motivo, ator e data.
- **Nenhuma função pública apaga questões, tentativas ou simulados.** Não há exclusão física no código de aplicação.
- `questions:listArchived` alimenta o frontend; questões arquivadas são filtradas das novas práticas e dos novos simulados. A filtragem no servidor é feita em `simulations:start`, que rejeita questão arquivada com `QUESTION_ARCHIVED`.
- Simulados já criados continuam referenciando seus `questionIds`; a correção e o histórico permanecem acessíveis mesmo depois de arquivar ou restaurar.
- O catálogo de questões pode ser reimportado (`--replace` apenas em `questions`); o estado de arquivamento fica em `questionArchives` e não é perdido.
- As correções pontuais de gabarito da PR #9 estão congeladas em `scripts/editorial_overrides.json` (50 registros, todos dentro dos marcadores explícitos). O parser aplica o overlay depois de interpretar o markdown; assim, regenerar os JSON não desfaz as correções. As 9 pendências de imagem continuam sem resposta inventada.

### 1.8 Cache e PWA

- `public/data/precache.json`, `public/version.js` e `public/sw.js` continuam gerados por `scripts/parse_questions.py`; o hash inclui todos os novos ativos, inclusive `config.js`, `css/auth.css`, `js/cloud-loader.js` e `js/cloud.bundle.js`.
- O service worker usa cache-first para ativos e network-first para navegação, com fallback para `index.html`. Figuras do Harrison continuam fora do precache (carregadas sob demanda), mas entram no hash de versão.
- O hash de versão normaliza quebras de linha de arquivos de texto e ordena os caminhos em formato POSIX, para que Windows e Linux gerem o mesmo `version.js`/`sw.js`.
- O bundle da nuvem é sempre carregado, pois contém a tela de acesso e o gate. O precache o inclui para uso offline; o CSS da tela também é estático. A autenticação bloqueia a renderização do conteúdo, mas os arquivos estáticos de questões continuam publicamente legíveis neste repositório público.
- `scripts/serve.py` passou a servir `/aprovado/`, coerente com o manifest e com o nome do repositório.

## 2. Modelo de dados (Convex)

| Tabela | Função | Índices principais |
| --- | --- | --- |
| `users` | papel e datas | `by_role` |
| `questions` | catálogo derivado (gabarito/alternativas) | `by_question_id`, `by_subject_aula` |
| `questionArchives` | projeção atual de arquivamento | `by_question_id`, `by_status` |
| `questionArchiveEvents` | trilha append-only | `by_question`, `by_actor` |
| `userPreferences` | tema e paleta por usuário | `by_user` |
| `userStudyState` | ponto de retomada/last por usuário | `by_user` |
| `userQuestionProgress` | projeção atual por questão | `by_user_question`, `by_user_active`, `by_user_lesson` |
| `userLessonStates` | instante de limpeza por aula | `by_user_lesson` |
| `answerAttempts` | histórico imutável de tentativas | `by_user_attempt`, `by_user_answered`, `by_user_question`, `by_simulation` |
| `simulations` | histórico de simulados | `by_user_started`, `by_user_status` |
| `simulationAnswers` | respostas atuais de um simulado | `by_simulation_question`, `by_simulation_order` |

Componentes instalados: `auth`, `authPassword`, `authUsername` e o rate limiter interno do componente `authPassword`.

## 3. Autorização e segurança

- `requireUser` resolve sessão → usuário; `requireAdmin` exige papel admin. Não existe `userId` como argumento de nenhuma função pública do APROVADO.
- Erros esperados usam `ConvexError` com códigos (`UNAUTHENTICATED`, `FORBIDDEN`, `QUESTION_NOT_FOUND`, `QUESTION_ARCHIVED`, `SIMULATION_NOT_FOUND`, etc.). O cliente exibe mensagens genéricas e evita vazar detalhes internos.
- O servidor rejeita tentativas cujo `choice` não exista nas alternativas do catálogo e calcula `correct` com o gabarito; o cliente não envia `correct`.
- Timestamps de cliente são limitados a uma faixa válida (`2020` até o presente + 5 min) para evitar datas absurdas; o servidor grava também `recordedAt` (`Date.now()`).
- Arquivamento exige motivo (8–500 caracteres), data e ator. A lista de arquivadas, agora autenticada, expõe apenas IDs.
- O token de sessão fica no `localStorage`; não há cookie httpOnly porque o modo é uma SPA estática. O site deve ser servido por HTTPS em produção. Não foi adicionada Content Security Policy (ela exigiria revisar os estilos inline existentes e o Google Fonts).
- Não foram adicionados segredos, tokens ou chaves ao repositório. `.env.local` e `.convex/` estão ignorados.

## 4. Pendências e dependências

### Dependem do proprietário / Convex real

1. Criar o projeto e os deployments Convex (dev e produção) e fazer login com a conta do proprietário.
2. Importar o catálogo no deployment escolhido.
3. Definir o primeiro admin (internal `users:setRole`).
4. Atualizar `public/config.js` com a URL do deployment e regenerar cache/versionamento.
5. Configurar backups/exportação, retenção e política de privacidade.
6. Revisar e aprovar a PR desta branch mirando `main`; publicar somente depois de testar o login obrigatório contra o deployment de produção.
7. Se desejado, habilitar OAuth/passkeys/recuperação de senha e um painel administrativo (não implementados).
8. Desenhar a substituição de progresso via importação autenticada (hoje bloqueada por segurança).
9. Resolver a dívida visual herdada da PR #10 (contraste e overflow em `.stats-row` a 360 px) em uma PR visual separada.

### Não pode ser executado nesta preparação

- Deploy de produção (`npx convex deploy`), publicação no GitHub Pages, merge em `main`, importação em produção, promoção de admin em produção.
- Criação de credenciais ou contas em serviços de terceiros.
- Testes contra produção (não há deployment criado).

## 5. O que já está pronto para a próxima etapa

- Backend Convex completo para autenticação com e-mail como identificador, progresso individual, preferências, ponto de retomada, histórico de tentativas, arquivamento lógico, auditoria de arquivamento e simulados. Todas as operações de dados de usuário exigem sessão.
- Cliente vanilla com tela de acesso obrigatória, login real, criação de conta, migração confirmada, outbox offline, retry, isolamento local por conta, filtragem de arquivadas e bloqueio de importação autenticada.
- Testes automatizados: 26 de frontend/conteúdo/cache/parser, 11 de navegador (tela de acesso e UI com fixture), 11 de integração Convex real e 11 etapas de E2E de nuvem no navegador.
- Documentação de operação e de decisões; scripts de build, seed, papel administrativo e testes.
- Bundle e ativos gerados versionados, com cache do PWA atualizado.

## 6. Testes e critérios de aceite atuais

- `npm test` — contrato da fila, sanitização, auth-utils, integridade dos 9.194 itens, 50 correções restritas ao overlay, 9 pendências de imagem, figuras, cache, regressão da referência `EDITORIAL_ARCHIVED_IDS` e reprodução integral pelo parser.
- `npm run test:browser` — tela de acesso (validação, mostrar/ocultar senha, responsividade 360–1440 px, axe, erro de conexão), UI autenticada com fixture (quiz, tema/paleta, teclado, skip link, layout, axe com linha de base herdada e service worker offline).
- `npm run test:convex` — autenticação obrigatória, cadastro/login por e-mail, autorização, isolamento A/B, idempotência, limpeza lógica, catálogo, arquivamento/restauração, simulado e histórico.
- `npm run test:cloud-e2e` — visitante bloqueado, validação, cadastro, login, senha errada, e-mail duplicado, logout, reload com sessão, duas contas isoladas, fila offline, sessão revogada no servidor, reload offline com service worker, mobile e nova entrada.
- A validação contra o backend de produção continua pendente enquanto não houver projeto/deployment Convex do proprietário.
- `npm run typecheck` — TypeScript do backend e dos componentes gerados.

Acessibilidade: não há violações críticas novas. Permanecem duas falhas de contraste (WCAG AA) herdadas da PR #10, registradas na linha de base do teste de navegador (`#brand-date` e `.brand-data-note`). O layout com o botão de conta foi ajustado para caber em 360 px; o restante do frontend mantém a dívida visual da PR #10.

## 7. Decisões de escopo

- Não foi feita migração de conteúdo pedagógico nem alteração de enunciados/alternativas. As únicas mudanças editoriais foram preservar as correções já aprovadas na PR #9.
- Não foi implementado login fictício, mock de autenticação ou deployment simulado. O Convex local usado nos testes é um backend real, anônimo e temporário; nada disso foi commitado.
- Não foi alterado `main`, não foi executado deploy e não foi realizado merge. A publicação do login obrigatório está bloqueada pela ausência de deployment Convex de produção e de credenciais do proprietário.
- A sincronização é explícita e confirmada pelo servidor; o sucesso é mostrado só depois dos `ackedOpKeys`.
