# Aprova360 — plano de implementação e decisões técnicas

## Estado e proteção
- Branch de trabalho: `feat/aprova360-foundation-2026-12`.
- `main` e GitHub Pages de produção não devem ser alterados durante o desenvolvimento.
- Publicação exclusivamente manual por `workflow_dispatch`; nenhum deploy será disparado por esta branch.
- Não realizar merge, migração de banco ou provisionamento de credenciais sem validação e autorização específicas.

## Requisitos funcionais consolidados
1. Três paletas selecionáveis: Azul Institucional, Grafite e Esmeralda, cada uma em modo claro e escuro.
2. Textos longos (enunciados, textos-base, comentários e justificativas) justificados; títulos, alternativas curtas, tabelas, indicadores e navegação mantêm alinhamento adequado à leitura.
3. Corrigir exclusivamente questões cujo campo de resposta esteja explicitamente marcado como não encontrado/não explicitado. Recuperar o gabarito da fonte ou da resolução já existente; não revisar comentários de questões que já possuem resposta.
4. Login multiusuário com conta master reservada `APROVA360`, painel administrativo, permissões por módulo e auditoria.
5. PostgreSQL como persistência oficial de progresso, identidade estável das questões e versões editoriais; progresso não pode depender do dispositivo.
6. Arquivamento lógico de questões. Nunca apagar respostas, versões ou resultados históricos em cascata.
7. Nenhuma alteração de conteúdo pode zerar ou recalcular resultados históricos sem política explícita.

## Arquitetura-alvo
- Frontend PWA: manter HTML/CSS/JavaScript vanilla na primeira etapa; modularizar gradualmente.
- API: autenticação e autorização exclusivamente no servidor; sessão segura, rate limiting e trilha de auditoria.
- Banco: PostgreSQL com migrações versionadas, constraints e isolamento por `user_id`.
- Conteúdo: IDs estáveis por questão, tabela de versões e revisões editoriais; separar conteúdo publicado do progresso individual.
- Offline: cache de leitura e fila de sincronização; servidor é a fonte oficial após autenticação.
- Senhas: hash Argon2id (ou algoritmo equivalente aprovado), nunca armazenar nem exibir senha em texto puro.

## Modelo de dados inicial
- `users`, `user_module_permissions`
- `questions`, `question_versions`, `content_revisions`
- `user_question_progress`, `user_favorites`, `user_notes`
- `user_simulations`, `user_activity`, `user_preferences`

## Política de arquivamento
Arquivar com `deleted_at`, `deleted_by`, `deletion_reason` e `status`. Questão arquivada não aparece em novas aulas/simulados, mas continua acessível para histórico e auditoria. Administrador autorizado pode restaurar.

## Etapas e critérios de aceite
1. Fundação visual e proteção de release: temas, acessibilidade, justificativa, cache isolado por namespace; sem publicação automática.
2. Correção pontual de gabaritos: localizar apenas marcadores explícitos de resposta não encontrada/não explicitada, recuperar a resposta com base na fonte ou resolução existente e manter pendente qualquer caso sem evidência suficiente.
3. Testes e integridade: validação JSON, parser, IDs estáveis, referências e regressões.
4. API e autenticação: contas, master protegida, permissões por módulo, sessões, rate limiting e auditoria.
5. PostgreSQL: progresso multiusuário, versões, migrações, backup/restore e sincronização offline.
6. Painel administrativo e gestão editorial: CRUD, arquivamento/restauração e trilha de auditoria.
7. E2E, segurança, revisão manual e release manual.

## Pendências que exigem configuração/decisão antes da etapa de backend
- Provedor/ambiente PostgreSQL e credenciais de homologação.
- Forma segura de provisionar a conta master (secret de ambiente ou bootstrap de uso único).
- Domínio/API e origem CORS para o frontend GitHub Pages.
- Política de retenção, backup e recuperação de dados.
- A política de arquivamento já está definida; nenhuma exclusão física em cascata será implementada.

## Regra de release
CI pode validar branches e PRs. Publicação deve ocorrer somente por acionamento manual consciente a partir da referência aprovada. Não usar `push` para `main` como gatilho de deploy.

## Correção pontual de respostas não encontradas — 17/12/2026

Escopo restrito aos registros cujo campo de gabarito estava explicitamente marcado como `não explicitado no PDF (ver comentário)`. Foram localizados e corrigidos dois registros, usando exclusivamente a resolução comentada já presente em cada questão:

- `farmacia:21:1` — alternativa D (Toxicologia Social).
- `portugues:07:1` — alternativa A (sujeito “você”).

Nos dois casos, `gabarito` e `gabaritoRaw` foram preenchidos, `scorable` foi habilitado e `gabaritoNote` registra que a resposta foi recuperada do comentário existente. Nenhum enunciado, alternativa ou comentário foi reescrito.

O script `scripts/audit_question_completeness.py` verifica somente marcadores explícitos de resposta não encontrada/não explicitada. Ele não faz auditoria geral dos comentários nem tenta inferir respostas.
