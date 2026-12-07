# CLI opcional

O [PROTOCOL.md](../PROTOCOL.md) é o caminho recomendado e funciona sem instalar o CLI. Este manual descreve o acelerador local da versão 0.2.0. Ele não substitui a revisão do usuário para conteúdo privado.

## Pré-requisitos

- Node.js 22 ou superior.
- `gh` autenticado no GitHub com credencial de bootstrap no keyring (`gh auth login`). O token fino de runtime não deve estar em `MEMOBOT_GITHUB_TOKEN` durante bootstrap.
- Gitleaks instalado no `PATH`, ou `MEMOBOT_SYNC_GITLEAKS` apontando para o caminho absoluto do executável. A instalação fixa o caminho e a impressão digital do scanner.
- Para uso OpenBot, a instalação reconhece as pastas locais de agentes e skills. Claude Code e Codex ainda não têm adaptadores de coleta nesta versão.

## Obter os pins e instalar

O comando gerado para instalação deve usar o commit de 40 caracteres e o SHA-256 da árvore da mesma release pública revisada. Não use uma tag móvel nem combine valores de releases diferentes. A forma é:

```sh
npx --ignore-scripts github:BonoraAI/memobotserv#<commit-40> init --commit <commit-40> --tree-sha256 <sha256-da-árvore>
```

Para inspecionar a conta, o harness e o destino sem provisionar, acrescente `--plan` ao mesmo comando com pins. O plano usa o `gh` autenticado no keyring e verifica o scanner; não grava no GitHub nem instala a rotina. A forma `memobotserv init` consulta os metadados públicos da última release validada e imprime a linha fixada correspondente; confira a release e os dois pins antes de executá-la. O comando de instalação deve rodar num terminal sem `MEMOBOT_GITHUB_TOKEN`.

Por padrão, o instalador cria ou reutiliza somente `<login-github>/meu_memobotserv`, privado e pertencente à conta autenticada; o `memobot.json` é criado por compare-and-swap. Não reutiliza automaticamente um repositório desconhecido. A instalação mantém launcher e estado local em pasta protegida do usuário. O comando termina com `harness_setup_required`: no OpenBot, importe a skill local `memobotserv-rotina` indicada pelo recibo e envie a frase exata devolvida pelo instalador para o agente titular. Ele executa uma prévia antes de criar a rotina; criar/ativar rotina segue as autorizações próprias do OpenBot.

O recibo de `init` fornece `launcher.executable` e `launcher.prefixArgs`. Chame esse executável pelo caminho absoluto com o vetor `prefixArgs` seguido dos argumentos do comando, cada item separado. Não chame Node diretamente para executar operações locais. O launcher limpa o ambiente e valida a instalação antes de abrir a credencial do cofre. Não defina `NODE_OPTIONS` nem `NODE_PATH` para essa chamada.

## Preparar a credencial de runtime

A credencial fina para o repositório de dados é diferente da credencial de bootstrap de `gh`. Guarde-a no cofre do sistema usado pelo launcher; nunca em arquivos do repositório, linhas de comando, URLs, logs ou configuração do harness.

- **Windows:** use o launcher local com `vault-store` em um terminal interativo e digite o token no prompt protegido. O chamador cifra o valor com DPAPI para o usuário atual.
- **macOS:** no Acesso às Chaves, crie um item de senha com nome `memobotserv:<installationId>` e conta `memobotserv`, usando o `installationId` do recibo. A sessão precisa permitir que `security` leia o item.
- **Linux:** use `secret-tool store --label=memobotserv service memobotserv installation <installationId>` em um terminal interativo com Secret Service disponível.

O token é encaminhado pelo chamador somente ao `sync` ou `mcp` depois das verificações locais. Não injete token no agendador nem no processo de bootstrap.

## Configurar o MCP local

Configure o cliente MCP para iniciar `launcher.executable`, os elementos de `launcher.prefixArgs`, `mcp`, `--agent-id` e o ID estável do agente; cada valor é um argumento separado. Opcionalmente acrescente `--role` e um dos papéis `read-only`, `agent` ou `admin`. O launcher usa o proprietário, o ID numérico e o branch padrão da instalação. O GitHub confirma esses dados e a visibilidade privada imediatamente antes de cada gravação. `admin` pode solicitar restauração, que é uma operação diferente da importação portátil descrita no protocolo.

As ferramentas disponíveis incluem `memobot_list`, `memobot_get`, `memobot_put` e `memobot_restore`. Para criar com `memobot_put`, use `expectedRevision: null`; para atualizar, use a revisão atual. Releia depois de conflitos. `memobot_restore` exige papel `admin`, commit de origem e `expectedHead`; primeiro use `apply: false` e revise o plano. `apply: true` pode remover arquivos dentro do escopo explicitamente aprovado (`agent` ou `config`). A restauração administrativa pode aplicar deleções do plano; isso não faz parte da restauração portátil conservadora, que não apaga automaticamente dados do harness de destino.

Em uma configuração direta por variáveis de ambiente, defina também `MEMOBOT_GITHUB_REPO_ID` com o ID numérico do repositório aprovado nos metadados `GET /repos/{owner}/{repo}` do GitHub. Instalações existentes feitas com `init` reutilizam o ID gravado no estado local. A validação offline dispensa esse valor.

## Coleta de memórias e aprendizados do titular

A coleta agendada atual cobre perfis, instruções e skills. Memórias e aprendizados são uma exportação manual separada por titular; seu selo registra hash e cobertura, mas não atesta de forma independente a origem dos dados. O fluxo OpenBot confia na identidade lida na sessão titular e no operador que aprova a gravação.

1. Na sessão do titular, confirme a identidade com `openbot.read_agent({})`.
2. Chame `openbot.list_memories` sem `agentId` e percorra todas as páginas. Preserve `inclusion` se disponível. Não exporte memória de outro titular.
3. Inclua aprendizados somente de correções do usuário e revisões de skill selecionadas explicitamente pelo titular. Não exporte chat bruto, prompt oculto ou raciocínio interno.
4. Envie pelo stdin do chamador local o envelope v2 com `schemaVersion: 2`, `agentId`, `memories` e `learnings`. Cada coleção traz `coverage` (`complete`, `partial` ou `unavailable`) e `entries`; cada registro contém `id`, `created`, `source`, `scope`, `body` e `inclusion` opcional. Use `collect --owner-agent <id>`. O núcleo valida, verifica e sela o lote, mas o selo só comprova consistência e hash, não a origem. O fluxo confia na identidade lida na sessão titular do OpenBot e no operador que aprova a gravação. O perfil deve existir; o caminho é resolvido pelo `profile.id`. Use `memobotserv --help` para ajuda global; não há `collect --help` separado.
5. Para prévia sem escrita, passe ao chamador `sync --snapshot <caminho-absoluto> --manifest-sha256 <sha256> --digest <sha256> --dry-run` usando o recibo da coleta. A resposta traz `head`, `batchDigest`, contagens e plano, mas não os corpos dos documentos. Antes da aprovação, mostre em canal privado os corpos minimizados de todos os documentos que serão gravados, com destino, caminhos, escopos, cobertura e hashes. Inspecione a entrada selada e os bytes projetados; sem verificar a minimização e os bytes exatos, não aplique. A aprovação vincula conteúdo, revisão, destino e caminhos.
6. Para aplicar, repita `--snapshot`, `--manifest-sha256` e `--digest` da prévia, mais `--apply --expected-head <sha> --expected-batch <sha256>`. A ferramenta refaz a prévia e recusa se head ou lote divergir. Para exportação do titular, confirme no terminal interativo digitando `APROVAR <batchDigest>`. Se o plano incluir `action: schema` para promover `memobot.json` a schema v2, pause os escritores v1 e digite `MIGRAR-V2 <batchDigest>`. Esse commit altera somente `memobot.json` (`operation: promote-schema`, `syncDeferred: true`); memórias e aprendizados exigem nova selagem, prévia e aprovação. Perfis v1 seguem legíveis e defaults são preservados. Sem confirmação interativa, se o digest não corresponder ou se head/lote mudar, a gravação para. Em resultado remoto incerto, leia GitHub antes de nova tentativa.

Um registro não recebe escopo mais amplo por ser copiado. Se o harness de destino não puder preservar o escopo, omita o registro da importação e declare a limitação. Antes da importação nativa em outro harness, releia a identidade e os arquivos de destino; qualquer mudança desde a prévia exige nova revisão e aprovação.

## Atualização e remoção local

Para atualizar, prepare um checkout limpo da revisão aprovada, instale dependências com `npm ci --ignore-scripts` e invoque o launcher fixo com `upgrade --source <caminho-absoluto-do-checkout> --commit <commit-40> --tree-sha256 <sha256-da-árvore>`. Os pins precisam pertencer à mesma revisão. O launcher local permanece fixo e ativa a revisão verificada de forma atômica; a atualização preserva a skill importada e o recibo OpenBot.

Use `uninstall` pelo launcher local. A remoção apaga somente o estado local permitido, preserva o repositório remoto, o cofre e o staging, e exige desvincular primeiro uma rotina OpenBot registrada. Ela não apaga nem restaura os dados guardados no GitHub.

