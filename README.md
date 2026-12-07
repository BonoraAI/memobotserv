# memobotserv

**Diga ao seu agente: siga o [PROTOCOL.md](PROTOCOL.md) para guardar e recuperar sua memória em um repositório privado.**

O protocolo funciona sem instalar o memobotserv e não depende de um harness específico. O agente pode usar Git, a API do GitHub ou ferramentas MCP do GitHub. Antes de gravar dados pela primeira vez, ele mostra ao usuário o destino e o conteúdo para revisão.

## O que fica no repositório

Cada agente tem uma pasta `agents/<slug-do-nome>/` com perfil, instruções autorizadas, memórias, aprendizados e skills em texto. O formato v2 usa front matter explícito para registrar a origem, a data e o escopo de cada memória ou aprendizado. O protocolo também explica como ler dados v1, preservar arquivos antigos e restaurar conteúdo em outro harness sem ativar instruções ou skills automaticamente.

## Começar

1. Leia o [protocolo completo](PROTOCOL.md).
2. Diga ao seu agente: “Siga o PROTOCOL.md para configurar meu repositório privado de memória.”
3. Confirme a conta e o repositório privados que ele propõe.
4. Revise o conteúdo e os caminhos da primeira exportação. O agente só deve enviar depois da sua aprovação explícita.
5. Depois da gravação, confira o commit e a leitura de retorno no GitHub.

Não use um repositório público ou desconhecido para memórias de agentes. Segredos, credenciais, prompts ocultos, raciocínio interno e chats brutos nunca devem ser exportados. Dados pessoais só podem ser exportados com autorização explícita e minimização.

## Cobertura

O protocolo exige que o agente declare quais fontes conseguiu ler e quais ficaram de fora. No OpenBot, a coleta de memórias acontece na sessão do próprio agente titular e percorre todas as páginas de `openbot.list_memories`. Aprendizados entram somente quando o titular seleciona uma correção do usuário ou uma revisão de skill. A coleta agendada de perfis, instruções e skills não significa que memórias ou aprendizados também foram incluídos.

Claude Code, Codex e outros harnesses podem seguir o protocolo manualmente usando as ferramentas GitHub disponíveis. A restauração em contexto só vale como importação nativa se o harness oferecer e confirmar uma interface de importação. Sem ela, use apenas trechos que o usuário aprovou como referência não confiável, mantenha o escopo original e omita o que o harness não consiga isolar; diga que a memória nativa não foi instalada.

## CLI opcional

O CLI acelera coleta, validação e sincronização em ambientes suportados. O protocolo é a referência para adoção sem instalador. Consulte o [manual do CLI](docs/CLI.md) antes de usar: confira o schema e siga os passos de coleta, prévia e aplicação explícita documentados para a versão instalada.

## Exemplos fictícios

Veja [examples/](examples/agents/curador-de-amostras/) para um repositório de demonstração completo, sem dados de usuários reais.

## Contribuir

Leia [CONTRIBUTING.md](CONTRIBUTING.md). Alterações no protocolo devem ser testadas com um agente que não conhece o projeto e com um repositório fictício.


