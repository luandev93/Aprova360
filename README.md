# PorFarRev

Site estático para estudar questões de **Farmácia**, **Português**, **Informática**, **Raciocínio Lógico** e **Harrison (Autoavaliação)** para concursos públicos. A interface é em português (pt-BR), funciona no celular e pode ser instalada como aplicativo.

O endereço publicado é [https://luandev93.github.io/PorFarRev/](https://luandev93.github.io/PorFarRev/).

As questões vêm só dos dois arquivos em `sources/`. O parser não reescreve enunciado, alternativa, gabarito nem comentário, e não cria dica que não esteja no texto.

## Gerar os JSON

```bash
python3 scripts/parse_questions.py
```

O script grava um JSON por aula em `public/data/farmacia/` e `public/data/portugues/`, além de `public/data/relatorio.json`.

## Ver no computador

```bash
python3 scripts/serve.py
```

Abra [http://127.0.0.1:4173/PorFarRev/](http://127.0.0.1:4173/PorFarRev/). O prefixo `/PorFarRev/` é o mesmo da GitHub Pages.

## GitHub Pages

O workflow `.github/workflows/pages.yml` publica a pasta `public/` com `actions/upload-pages-artifact` e `actions/deploy-pages` a cada push em `main`.

Nas configurações do repositório, em **Pages**, a origem precisa ser **GitHub Actions**. Sem isso o workflow não publica o site.

## Instalar no celular

No Chrome (Android), use **Instalar app** quando o navegador oferecer a instalação. No Safari (iPhone), o botão mostra o caminho: Compartilhar > Adicionar à Tela de Início. O service worker guarda a interface e as questões para uso offline.
