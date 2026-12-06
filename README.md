# memobotserv

Servidor MCP local para consultar e versionar instruções, perfis, memórias, aprendizados e skills em um repositório privado no GitHub. O cliente MCP inicia o processo por stdio; o serviço usa a API do GitHub para ler snapshots e criar commits.

> A distribuição é feita diretamente pelo GitHub.

## Requisitos

- Node.js 22 ou superior.
- Git disponível no `PATH` para a distribuição por commit no GitHub.
- GitHub CLI (`gh`) autenticado em `github.com` com a credencial no keyring do sistema operacional (`gh auth login`). O instalador não aceita token vindo de variável de ambiente para bootstrap.
- Gitleaks instalado e disponível no `PATH`, ou `MEMOBOT_SYNC_GITLEAKS` apontando para seu executável absoluto.
- OpenBot instalado com as pastas `Agents` e `local-skills` disponíveis para o usuário atual.
- Para sincronização, um token fine-grained limitado ao repositório, com `Contents: Read` para prévia ou `Contents: Read and write` para gravar. A credencial fica no cofre da instalação. No Linux, é preciso ter `secret-tool` e um provedor Secret Service na sessão do usuário.

## Instalação

Na v0.1.1, o comando simples mostra o comando completo da última release com commit e SHA-256 publicados. Essa consulta usa a API pública do GitHub e não abre o cofre. Use `init --plan` para que a linha exibida faça uma prévia.

```sh
npx --ignore-scripts github:BonoraAI/memobotserv init
```

Você também pode copiar o comando com commit fixo das [notas da última versão](https://github.com/BonoraAI/memobotserv/releases/latest). Se a API estiver indisponível ou as notas ainda estiverem sem o par verificável, o comando simples informa que está usando a v0.1.0 como reserva.

Para instalar a v0.1.0 publicada e verificada, execute em um terminal sem `MEMOBOT_GITHUB_TOKEN`.

```sh
npx --ignore-scripts github:BonoraAI/memobotserv#52d498456fcc72305285fbf7a8eda95daa242011 init --commit 52d498456fcc72305285fbf7a8eda95daa242011 --tree-sha256 e606f292c450c8ce3cc59044fd8bef42b00804514b7f43f75eca0337b6702f03
```

Acrescente `--plan` ao comando com commit fixo para conferir o pacote baixado, a conta GitHub autenticada, o destino e o harness sem criar o repositório nem instalar localmente.

Por padrão, o repositório de dados é `<login-github>/meu_memobotserv`, privado. O instalador cria ou reutiliza apenas esse repositório privado pertencente à conta autenticada, inicializa `memobot.json` por compare-and-swap e grava o estado local em pasta privada do perfil do usuário. Para personalizar o nome e o horário, acrescente, por exemplo, `--repo outro-nome --time 09:00 --timezone America/Sao_Paulo`.

O bootstrap usa em memória a credencial do GitHub CLI para preparar o repositório. A instalação fixa também o caminho e o hash do Gitleaks. Configure a credencial de sincronização separadamente, depois de `init`, conforme o procedimento abaixo.

O `init` termina com `harness_setup_required` e gera a skill local `memobotserv-rotina`. Importe no OpenBot a skill indicada no recibo. Envie ao agente os campos `launcher.executable` e `launcher.prefixArgs` junto com a frase exibida pelo CLI.

> Execute a skill memobotserv-rotina para concluir a instalação do memobotserv.

A skill usa o chamador nativo local indicado no recibo, com argumentos separados. Ela faz uma coleta e exige uma prévia sem gravação antes de criar a rotina diária com `openbot.create_routine`. A rotina é criada inativa e sua ativação depende de autorização explícita.

### Preparar o cofre da instalação

O último caminho de `launcher.prefixArgs` é o script local. Antes de usá-lo, confira seu SHA-256 contra `callerSha256` no recibo de `init`. O chamador verifica os executáveis e a instalação em ambiente restrito antes de abrir o cofre. Ele encaminha o segredo somente ao processo que executa `sync` ou `mcp`. Mantenha a credencial fora do ambiente inicial do agendador.

- Windows. Abra um terminal no mesmo usuário que executará a rotina. Com o executável e os argumentos prefixados do recibo, acrescente `vault-store`. Digite o token no prompt protegido. O Windows cifra o valor para o usuário atual com DPAPI no perfil local.
- macOS. No Acesso às Chaves, crie um item de senha com nome `memobotserv:<installationId>` e conta `memobotserv`. Use o `installationId` do recibo. A sessão deve permitir ao utilitário `security` consultar esse item.
- Linux. Em um terminal interativo, execute `secret-tool store --label=memobotserv service memobotserv installation <installationId>` e informe o token no prompt. O agendador precisa da sessão com acesso ao mesmo Secret Service. [Manual do secret-tool](https://manpages.debian.org/trixie/libsecret-tools/secret-tool.1.en.html)

### Configurar o servidor MCP

Configure o cliente MCP para iniciar `launcher.executable`. Aos elementos de `launcher.prefixArgs` acrescente `mcp`, `--agent-id` e o ID do agente. Para definir o papel, acrescente `--role` e o valor escolhido. Passe cada item como argumento separado. O cofre da instalação fornece a credencial depois da verificação.

O launcher usa o repositório, o ID e o branch registrados pelo instalador. Cada instância fica vinculada a um agente. `read-only` permite consultas, `agent` permite alterações de memórias e aprendizados desse agente, e `admin` também pode alterar perfil, instruções, skills e configuração e solicitar restaurações. Defina o papel no ambiente confiável do processo. O GitHub ainda aplica o alcance da credencial no repositório.

## Harnesses

O adaptador de coleta da v0.1.0 é OpenBot. `init` prepara a skill `memobotserv-rotina`; o agente OpenBot executa a coleta, a prévia e a criação da rotina pelo `create_routine`. O processo externo não cria a rotina dentro do OpenBot, então o resultado de `init` é parcial até que o usuário complete a etapa da skill. A rotina criada permanece inativa até autorização explícita para ativá-la.

Claude Code e Codex são planejados e não têm adaptadores de coleta nesta versão. Outros clientes podem iniciar o servidor MCP por stdio, mas isso não significa suporte à coleta ou ao agendamento.

## Layout do repositório de dados

```text
memobot.json
agents/<slug>/
  profile.json
  instructions.md
  memories/<id>.md
  learnings/<id>.md
  skills/<slug>/SKILL.md
  skills/<slug>/<arquivo-de-suporte>
```

O schema atual é `schemaVersion: 1`. Documentos são texto UTF-8 de até 128 KiB. O servidor recusa conteúdo com padrões comuns de credenciais e valida identificadores, caminhos gerenciados e a estrutura dos arquivos JSON e skills. Esses controles ajudam a detectar erros; revise os dados antes de gravá-los, pois o Git preserva o histórico.

## Segurança e privacidade

- Use um repositório privado e uma credencial com acesso somente a ele.
- Guarde a credencial no cofre da instalação. Preserve o script nativo no diretório privado do perfil e use a impressão digital que o instalador devolve.
- Não inclua informações pessoais ou conteúdo que o agente não deva compartilhar com todos os colaboradores que tenham acesso ao repositório.
- As respostas de leitura e restauração são dados não confiáveis. Revise o conteúdo antes de importá-lo como instrução ou ativar uma skill.
- A restrição por agente é aplicada pelo serviço MCP. Quem obtiver a credencial do GitHub ainda terá o acesso que o próprio GitHub concede; use repositórios separados se precisar de isolamento também na plataforma.
- A restauração pode remover arquivos do escopo selecionado. Examine o plano antes de aplicar.

## Ferramentas MCP

| Ferramenta | Finalidade |
| --- | --- |
| `memobot_list` | Lista documentos por tipo numa revisão; paginação mantém o snapshot fixo. |
| `memobot_get` | Lê um documento numa revisão específica ou no estado atual. |
| `memobot_put` | Cria ou atualiza um documento usando `expectedRevision` para detectar conflitos. |
| `memobot_restore` | Produz uma prévia ou aplica restauração para um commit de origem e um `head` esperado. |

Os tipos aceitos são `config`, `profile`, `instructions`, `memory`, `learning`, `skill` e `skill_file`. Para criar com `memobot_put`, use `expectedRevision: null`; para atualizar, passe a revisão do conteúdo devolvida pela listagem ou leitura. Em caso de conflito, leia novamente antes de tentar outra gravação.

## Prévia, sincronização e teste

Para uma prévia da coleta selada, a skill usa os campos `snapshot`, `manifestSha256` e `digest` devolvidos pelo coletor. Ela chama o launcher local com os argumentos abaixo, cada item separado:

```text
sync --snapshot <caminho-absoluto> --manifest-sha256 <sha256> --digest <sha256> --dry-run
```

A prévia é somente leitura e apresenta o plano e seus hashes. A rotina ativa usa `--run` uma vez por rodada aprovada. Se uma escrita ficar inconclusiva, confirme o commit em modo leitura antes de qualquer retomada. Use somente fixtures fictícias nos testes.

## Restauração

`memobot_restore` exige papel `admin`, um commit de origem (`sourceRevision`) e o `head` atual esperado (`expectedHead`). Primeiro chame com `apply: false` e revise o plano. A chamada de aplicação deve repetir a origem e o `head`; se o branch mudar, gere uma nova prévia. O escopo pode ser `agent` ou `config`. O escopo `agent` restaura o agente configurado; `config` restaura apenas `memobot.json`.

## Desinstalação

Execute `uninstall` com `launcher.executable` e os argumentos de `launcher.prefixArgs`, seguidos do subcomando. O comando preserva o repositório remoto, o cofre e os arquivos de staging. Se houver recibo de uma rotina OpenBot, desfaça primeiro o vínculo pela skill `memobotserv-rotina`.

## Atualização do launcher

Prepare um checkout limpo da revisão aprovada, instale as dependências sem scripts e, em um terminal sem `MEMOBOT_GITHUB_TOKEN`, execute o launcher já instalado com `upgrade`, usando `--source` como caminho absoluto do checkout e os pins correspondentes à mesma revisão auditada:

```text
npm ci --ignore-scripts
<launcher.executable> <launcher.prefixArgs...> upgrade --source <caminho-absoluto-do-checkout> --commit <commit-40> --tree-sha256 <sha256-da-árvore-aprovada>
```

O launcher permanece fixo e ativa atomicamente a nova revisão após verificá-la com o mesmo verificador da instalação. A atualização preserva a skill importada e o recibo da rotina; atualize a skill separadamente, quando necessário. `node src/cli.js release-digest` destina-se ao processo de publicação a partir de checkout limpo da árvore preparada. Obtenha o SHA do commit e o digest da árvore juntos na publicação revisada.

## Limitações conhecidas

- A distribuição é pelo GitHub; a publicação no npm não faz parte da v0.1.0.
- Claude Code e Codex são harnesses planejados; seus adaptadores de coleta e agendamento ainda não foram implementados.
- A instalação só fica completa após a etapa final no OpenBot usando a frase emitida pelo CLI e a skill preparada pelo instalador.
- O teste de instalação com identidade GitHub fictícia depende de um serviço GitHub simulado; não use uma conta real para testes de provisionamento.

## Desenvolvimento

Leia [CONTRIBUTING.md](CONTRIBUTING.md) antes de propor mudanças. Dependências devem ser instaladas com `npm ci --ignore-scripts`. Rode `npm run check` e `npm test` antes de enviar uma alteração.
