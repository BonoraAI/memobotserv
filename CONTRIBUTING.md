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

## Integridade de releases

- A distribuição v0.1.0 é pelo GitHub; não documente ou publique uma instalação pelo npm.
- Documente `init` de instalação somente com `--ignore-scripts`, um commit Git de 40 caracteres e o SHA-256 da árvore da mesma revisão aprovada pelo release.
- `init --plan` também exige o commit e o SHA-256 da árvore aprovada; ele verifica se o pacote baixado corresponde ao digest informado. Gere o digest em checkout limpo do mesmo commit, no processo de release. Não use um digest calculado de uma cópia desconhecida como referência confiável.
- Depois da instalação, chame `routine`, `collect`, `sync`, `mcp`, `upgrade` e `uninstall` pelo executável nativo `launcher.executable`, acrescente `launcher.prefixArgs` e preserve os argumentos separados.
- O chamador inicia o Node com um ambiente restrito. Só abre o cofre para `sync` e `mcp`, depois que a verificação local passou. Use credenciais fictícias nos testes e deixe `MEMOBOT_GITHUB_TOKEN` ausente no processo inicial.
- Para atualização, use checkout limpo da revisão revisada, instale dependências com `npm ci --ignore-scripts` e passe o caminho absoluto desse checkout e os dois pins da mesma revisão ao launcher `upgrade`. O launcher permanece fixo e a atualização preserva a skill e o recibo já importados.

## Pull requests

Inclua uma descrição concisa do comportamento alterado, os comandos de validação executados e qualquer impacto de compatibilidade. Para alterações de documentação, confirme que comandos, caminhos, opções e ferramentas citados existem no código da versão correspondente.
