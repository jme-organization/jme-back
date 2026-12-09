# Como contribuir

## Fluxo

1. Toda mudança começa numa **issue**, com o requisito e os critérios de aceite em Gherkin. Uma issue por
   problema pequeno; o que não cabe num PR revisável vira mais de uma issue.
2. Crie a branch a partir da `develop`:
   - `feature/issue-NN-descricao-curta` para funcionalidade ou documento
   - `fix/issue-NN-descricao-curta` para bug
3. Faça **commits atômicos** no padrão [Conventional Commits](https://www.conventionalcommits.org/pt-br/),
   sempre com o número da issue no final:

   ```text
   feat(escopo): o que a funcionalidade faz (#12)
   fix(escopo): o que deixou de quebrar (#15)
   docs(requisitos): o que mudou no documento (#2)
   ```

   | Tipo | Quando usar |
   |---|---|
   | `feat` | Nova funcionalidade |
   | `fix` | Correção de bug |
   | `docs` | Somente documentação |
   | `test` | Somente testes |
   | `refactor` | Muda o código sem mudar o comportamento |
   | `chore` | Configuração, dependências, versão |
   | `ci` | Pipeline do GitHub Actions |

4. Se a mudança altera regra, rota, tela ou dado pessoal, atualize `docs/` **no mesmo PR** (ver a
   [regra de sincronização](docs/README.md#regra-de-sincronização-docs--código)).
5. Abra o **Pull Request para a `develop`** com `Closes #NN` na descrição. O CI precisa passar.
6. **Release:** `release/X.Y.Z` sai da `develop`, atualiza o `CHANGELOG.md` e a versão do projeto, entra na
   `main` por PR e recebe a **tag anotada** `vX.Y.Z` ([SemVer](https://semver.org/lang/pt-BR/)) e a
   Release no GitHub. Depois, a `main` volta para a `develop`.

## Versionamento (SemVer)

- `MAJOR`: quebra quem usa (formato de rota, contrato, dado salvo)
- `MINOR`: funcionalidade nova compatível
- `PATCH`: correção compatível

Enquanto o projeto estiver em `0.x`, cada marco é uma versão `MINOR`.

## Labels

Toda issue leva um `type:*`, um `priority:*` e um `status:*`; `stack:*` e `scope:*` quando ajudam a filtrar.
O `status:*` acompanha o fluxo: `ready` → `in-progress` → `review` → `done`.

## Antes de abrir o PR

```bash
npm run lint
npm test
```
