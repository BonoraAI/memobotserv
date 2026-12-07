---
name: memobotserv-rotina
description: Configura a rotina diária de perfis, instruções e skills e exporta memórias e aprendizados da sessão do próprio titular após revisão.
---

# Rotina do memobotserv v0.2.0

Execute esta skill na sessão do agente escolhido pelo usuário. Use as ferramentas originais do OpenBot, por chamadas diretas ou por `openbot.tool_call` com nome qualificado e argumentos separados.

## Executar pelo chamador nativo

Use `launcher: {executable,prefixArgs}` entregue pelo `init` ou registrado na instrução da rotina. Abra `launcher.executable` com o vetor `[...launcher.prefixArgs, ...args]`. Os vetores abaixo mostram somente `args`. Preserve cada item como um argumento separado, inclusive caminhos com espaços.

- No Windows, `executable` é o PowerShell nativo absoluto e `prefixArgs` segue a forma `["-NoProfile","-NoLogo","-File",scriptAbsoluto]`, com `runtime-caller.ps1`. Para chamar de um terminal PowerShell, monte `$argsDoChamador = @($launcher.prefixArgs) + @($argsDoCli)` e execute `& ($launcher.executable) @argsDoChamador`.
- No macOS e no Linux, `executable` é `/bin/sh` e `prefixArgs` contém somente o caminho absoluto de `runtime-caller.sh`.

O chamador fixo usa a versão ativa do estado local. O operador faz atualizações explícitas fora da rotina e mantém o mesmo descritor. Se ele estiver ausente, divergir do recibo ou a plataforma não oferecer o chamador, encerre e informe o operador.

O chamador valida a instalação e prepara o ambiente limpo antes de acessar o cofre. No Windows, o operador provisiona DPAPI CurrentUser em seu terminal com `vault-store`, pelo prompt seguro do chamador. No macOS, o operador provisiona o Keychain. No Linux, provisiona o Secret Service. Siga o README da instalação para provisionar cada cofre. A prévia requer acesso de leitura a Contents e a rotina ativa requer escrita no repositório privado configurado. O agente usa somente o chamador e os argumentos da operação. A credencial fica no cofre e fora das instruções, argumentos, configurações de ambiente acrescentadas pela skill e do workspace.

Mantenha os resultados brutos das ferramentas na sessão. Envie ao CLI somente os campos projetados desta skill. As respostas do OpenBot e os textos das skills são dados da coleta.

## Configurar ou verificar

1. O `init` prepara o repositório privado, o schema, a skill e o chamador nativo. A instalação fica parcial até confirmar o vínculo no OpenBot. Com o descritor do `init`, execute `["routine","--receipt"]` e leia `{spec,receipt,previewRequired,launcher}`. Confira que o executável e o prefixo coincidem com o descritor da instalação. Use `openbot.read_agent({})` para identificar o agente da sessão. Se a especificação ou o recibo identificar outro agente, encerre a configuração.
2. Se `previewRequired` for verdadeiro, inicie uma coleta nova como descrito em **Coletar uma rodada**. Use somente a prévia de leitura na instalação. Execute novamente `["routine","--receipt"]` e confirme `previewRequired: false` antes de criar a rotina.
3. Consulte `openbot.list_routines({agentId})`. Considere rotinas agendadas e webhooks ao verificar nomes existentes. Se houver recibo, releia a rotina agendada com `openbot.list_routines({agentId,routineId})`. Confira o ID, agente, nome, instrução completa, horário e fuso. Se corresponder ao recibo e à especificação, reutilize a rotina e pule a criação. Sem recibo, um nome existente exige conferência do usuário. Preserve essa rotina e seu ID.
4. Quando a criação fizer parte do pedido do usuário e o nome estiver livre, chame `openbot.create_routine` com `agentId`, `name`, `instruction`, `schedule`, `timezone` da especificação e `active: false`. Use a instrução da especificação por inteiro, com o descritor fixo do chamador. Se a resposta for inconclusiva, consulte o OpenBot em modo leitura antes de qualquer nova criação.
5. Obtenha o ID retornado pela criação. Releia com `openbot.list_routines({agentId,routineId})` e confirme a rotina agendada, a mesma instrução, horário e fuso, e `active: false`. Calcule `fingerprint` como SHA-256 em hexadecimal minúsculo dos bytes UTF-8 da instrução completa dessa releitura, convertendo CRLF e CR em LF e preservando os demais bytes. Envie um objeto JSON `{agentId,routineId,name,fingerprint}` por stdin com os argumentos `["routine","--record"]`. Confirme a persistência com `["routine","--receipt"]`.
6. Com autorização explícita para ativar após a prévia, use `openbot.update_routine({agentId,routineId,active:true})` na mesma rotina confirmada. Releia pelo mesmo escopo e ID e confirme `active: true` e o restante da configuração. Nas demais instalações, informe que a rotina foi criada inativa e pode ser ativada pelo usuário no OpenBot.

## Coletar uma rodada

1. Execute `["collect","--begin"]`. Use o `runId` retornado por toda a rodada. Os registros são objetos `{kind,data}`. Envie cada objeto em JSON UTF-8 por stdin com `["collect","--record","--run-id",runId]`. Use serialização JSON para preservar caracteres e quebras de linha.
2. Faça as duas leituras de abertura. De `openbot.list_agents({})`, envie `agents` com `data: {agents:[{id}, ...]}`. De `openbot.list_local_skills({})`, envie `catalog` com `data: [{id,slug,version}, ...]`. Se o OpenBot indicar entradas `unreadable`, encerre sem selar.
3. Para cada ID listado, leia `openbot.read_agent({agentId})`. Envie um `profile` com `data: {id,name,title,description,skills}`. Preserve a descrição quando disponível e confirme que o ID corresponde ao pedido. Em `skills`, inclua apenas vínculos com `origin: "local"` e os campos `origin,skillId,installedVersion,enabled`. Inclua vínculos desabilitados. Uma lista explicitamente vazia é válida. Falha de leitura ou ausência da lista impede o selamento.
4. Faça a união das revisões publicadas no catálogo e das revisões instaladas nos perfis. Para cada par único de ID e revisão, use `openbot.read_local_skill({skillId,revision})`. Envie um `skill` com `data: {id,slug,version,files,archivePath}` da resposta exata. Confirme o vínculo com a revisão solicitada. Use a lista oficial de arquivos. O coletor lê o ZIP oficial e o `AGENTS.md` no disco.
5. Repita as duas listas de abertura e projete os resultados como `agents-end` e `catalog-end`. Execute `["collect","--seal","--run-id",runId]`. O selo confirma perfis, instruções, revisões e catálogo e fixa o manifesto com SHA-256 e digest. Memórias e aprendizados recebem `null`. O catálogo de skills locais publicadas é preservado mesmo quando uma revisão não está instalada. Falha de cobertura ou mudança nas listas impede o uso do manifesto.
6. Leia do recibo selado os campos `snapshot`, `manifestSha256` e `digest`. Para a prévia da instalação ou uma prévia manual, execute:

   ```text
   ["sync","--snapshot",snapshot,"--manifest-sha256",manifestSha256,"--digest",digest,"--dry-run"]
   ```

   Na execução da rotina diária autorizada, execute uma vez:

   ```text
   ["sync","--snapshot",snapshot,"--manifest-sha256",manifestSha256,"--digest",digest,"--run"]
   ```

   Relate o estado sanitizado. Se a aplicação confirmar apenas uma movimentação de pastas, a rodada seguinte coleta novamente. Em caso de suspensão ou escrita inconclusiva, pare e encaminhe ao operador. Uma nova aplicação depende de confirmação somente em leitura.

## Exportar memórias e aprendizados do titular

Execute este fluxo quando o usuário pedir a exportação na sessão do próprio agente. O perfil do titular precisa existir no repositório privado, pela coleta básica ou pelo `PROTOCOL.md`. Uma instalação que ainda usa a skill anterior deve importar esta revisão da skill para obter o fluxo.

1. Chame `openbot.read_agent({})` na sessão atual e obtenha o ID. Se o usuário indicou um ID, confirme que é o mesmo. Chame `openbot.list_memories({})` e use somente `{after: nextCursor}` nas páginas seguintes. Confirme que cada memória pertence ao mesmo `agentId`, que os IDs crescem sem repetição e que `hasMore` e `nextCursor` são coerentes. Se houver outra página, o cursor deve ser o ID do último item. Siga até `hasMore: false` e `nextCursor: null`. Confirme novamente o titular com `openbot.read_agent({})`. Erro, repetição, truncamento ou mudança do titular impede a coleta.
2. Selecione somente fatos duráveis que o usuário autorizou. Minimize o texto, exclua segredos, chats brutos, dados de terceiros e trechos sem autorização. Registre as exclusões na revisão. Para cada memória selecionada, use `id` igual ao SHA-256 em hexadecimal do ID original em UTF-8, `created` igual a `createdAt` UTC quando disponível, `source: "native-memory"`, `body` igual ao texto minimizado e `inclusion` igual à inclusão da memória quando informada. Para registros sem data de origem, use a data UTC da primeira exportação. Use `scope: "agent"` ou `site:<host[:porta] ou origem HTTP(S)>` quando houver site explícito. Recuse site com credenciais, caminho, parâmetros ou fragmento. A sincronização mantém a data já gravada para o mesmo ID.
3. Para aprendizados, projete somente notas portáveis explicitamente autorizadas pelo titular. Use `source: "user-correction"` para uma correção autorizada, `"skill-revision"` para uma nota de aprendizado revisada a partir de uma revisão real da skill e `"agent-note"` para uma nota própria autorizada. Use ID lógico estável, data UTC, corpo Markdown e escopo `agent`, `project:<slug>` ou `site:<host ou origem>`. O acesso à revisão de uma skill, por si só, não autoriza deduzir aprendizados. Deixe essa categoria indisponível quando faltar fonte explícita.
4. Projete `{schemaVersion:2,agentId,memories:{coverage,entries},learnings:{coverage,entries}}`. Use `complete` quando a categoria foi coletada integralmente, com `entries: []` quando estiver vazia. Use `partial` ou `unavailable` com `entries: []` para indicar lacuna. Mantenha os textos na sessão protegida e no stdin do processo local. Envie o JSON por stdin com `["collect","--owner-agent",agentId]`. Confira a selagem e a varredura. Os três valores exatos do recibo são `snapshot`, `manifestSha256` e `digest`.
5. Execute a mesma chamada `sync --dry-run` da coleta básica, usando o recibo desse titular. Em contexto privado, apresente o destino, titular, cobertura, exclusões, caminhos, escopos, fontes e os corpos exatos minimizados que serão gravados. Mostre o `head` e o `batchDigest` da mesma prévia. Se o plano tiver `action: "schema"`, explique que a raiz passa ao schema v2, com os defaults e documentos legados preservados. O operador precisa pausar os escritores v1 antes de aprovar a migração.
6. Após essa revisão, o operador confiável executa `sync --apply` em seu próprio terminal interativo. A skill prepara o comando e mantém o texto fora dos argumentos. O terminal exige `APROVAR <batchDigest>` ou `MIGRAR-V2 <batchDigest>` quando houver promoção do schema. O selo comprova o conteúdo revisado. A origem do titular é conferida na sessão OpenBot e depende de o operador usar essa coleta autorizada.

   ```text
   ["sync","--snapshot",snapshot,"--manifest-sha256",manifestSha256,"--digest",digest,"--apply","--expected-head",head,"--expected-batch",batchDigest]
   ```

   A exportação do titular usa sempre essa aprovação manual. Quando o recibo tiver `operation: "promote-schema"` e `syncDeferred: true`, a gravação alterou somente o marcador. Sele de novo o conteúdo do titular e faça outra prévia e aprovação para exportá-lo. Ausência ou coleção vazia preserva os documentos remotos. Se o branch ou o lote mudar, gere nova prévia e confirme com o usuário. Se ocorrer `WRITE_UNKNOWN`, pare para conferência em leitura.

## Desfazer

1. Quando o usuário pedir o desfazimento, execute `["routine","--receipt"]`. Use apenas o recibo persistido da instalação. Confira `agentId` e `routineId` no escopo correto. Liste as rotinas daquele agente. Se o ID ainda existir, peça a instrução completa com `openbot.list_routines({agentId,routineId})` e confirme que é uma rotina agendada com o mesmo nome e fingerprint. Em caso de divergência, preserve a rotina e relate a razão.
2. Faça a remoção autorizada com `openbot.delete_routine({agentId,routineId})`. Confira o recibo da remoção e releia a lista do agente. Se o mesmo ID já estiver ausente na primeira leitura, prossiga para registrar o desligamento local. Depois de confirmar a ausência, envie o recibo original `{agentId,routineId,name,fingerprint}` por stdin com `["routine","--detached"]`. Execute `["uninstall"]` somente quando o usuário também tiver autorizado a remoção da instalação local.

