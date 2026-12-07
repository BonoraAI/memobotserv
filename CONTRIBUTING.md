# Contribuindo

Obrigado por ajudar a melhorar o memobotserv.

## Antes de abrir uma contribuição

- Descreva o problema e o resultado esperado.
- Para mudanças de segurança, explique o limite de confiança e o comportamento esperado sem incluir credenciais ou dados privados.
- Para mudanças de formato, preserve compatibilidade com `schemaVersion` ou documente claramente a migração.

## Ambiente local

Requisitos: Node.js 22 ou superior.

```sh
npm ci --ignore-scripts
npm run check
npm test
```

Os testes devem usar somente fixtures fictícias e serviços simulados. Não configure token GitHub real para executar a suíte.

## Regras para dados e segurança

- Não envie tokens, segredos, dados de clientes, perfis reais, arquivos de memória ou aprendizados pessoais.
- Use nomes e conteúdo fictícios nas fixtures. IDs de fixture devem ser claramente sintéticos.
- Não inclua artefatos de operação, manifestos, recibos, diretórios de staging ou exports privados.
- Mantenha credenciais fora do código, dos testes, dos logs e das mensagens de commit.
- Mudanças no instalador devem explicar quais permissões solicita, onde a credencial fica e como desfazer a instalação.
- Conteúdo lido de repositórios e documentos de agentes deve continuar tratado como entrada não confiável.

## Protocolo universal v2

- Mantenha `PROTOCOL.md` como especificação independente de harness; o README deve encaminhar o agente ao protocolo antes de apresentar o CLI.
- Preserve a leitura dos documentos v1 sem front matter e os bytes originais de registros antigos. Mudanças no marcador raiz de v1 para v2 exigem escritores v1 pausados e revisão explícita.
- Mantenha o front matter de memórias e aprendizados restrito às chaves, ordem e valores definidos em `PROTOCOL.md`.
- Antes de fechar uma alteração de protocolo, peça a um agente que não conhece o projeto para seguir somente `PROTOCOL.md` em um repositório fictício. Cubra adoção, primeira exportação com aprovação, nova memória, aprendizado, conflito de head e restauração em outro harness; registre qualquer ajuda necessária.
- Use `examples/` com conteúdo inteiramente fictício para mostrar `memobot.json`, perfil, instruções, memória, aprendizado, skill e arquivo de apoio. Não inclua dados extraídos de agentes reais.
- Não descreva coleta automática de memórias ou aprendizados como cobertura completa enquanto o fluxo por titular não for implementado e validado.

## Integridade de releases

- A distribuição usa o GitHub. Nas notas da versão, publique a linha completa de instalação com `--ignore-scripts`, o commit de 40 caracteres e o SHA-256 calculado em checkout limpo desse commit com `node src/cli.js release-digest`.
- Inclua exatamente uma linha de metadados nas notas, no formato abaixo. Use o SHA completo do commit ao qual a tag aponta e o digest de execução aprovado no QA. Publique a linha junto com a instalação legível.
- `init` e `init --plan` sem pins exibem um comando com commit fixo. Mantenha essa descoberta limitada a consultas públicas da release e da tag. A prévia e a instalação com commit fixo validam o pacote antes de acessar o keyring.
- Depois da instalação, chame `routine`, `collect`, `sync`, `mcp`, `upgrade` e `uninstall` pelo executável nativo `launcher.executable`, acrescente `launcher.prefixArgs` e preserve os argumentos separados.
- O chamador inicia o Node com um ambiente restrito. Só abre o cofre para `sync` e `mcp`, depois que a verificação local passou. Use credenciais fictícias nos testes e deixe `MEMOBOT_GITHUB_TOKEN` ausente no processo inicial.
- Para atualização, use checkout limpo da revisão revisada, instale dependências com `npm ci --ignore-scripts` e passe o caminho absoluto desse checkout e os dois pins da mesma revisão ao launcher `upgrade`. O launcher permanece fixo e a atualização preserva a skill e o recibo já importados.

```text
<!-- memobotserv-pins:v1 commit=<40-hex> tree-sha256=<64-hex> -->
```

## Pull requests

Inclua uma descrição concisa do comportamento alterado, os comandos de validação executados e qualquer impacto de compatibilidade. Para alterações de documentação, confirme que comandos, caminhos, opções e ferramentas citados existem no código da versão correspondente.
