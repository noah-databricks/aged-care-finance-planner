# App source

AppKit app (Node + Express server, React client). The spreadsheet is [Univer](https://github.com/dream-num/univer) (Apache-2.0).

```
server/          API routes, Lakebase store, Delta mirror, assistant prompt and tools, overnight checks (agents/)
client/src/      React UI: workbook/ (sheet builder + assistant pane), pages/ (Pack, Inbox)
shared/engine/   TypeScript driver model, the same maths as the SQL views built by setup/build.py
```

## Local development

```bash
npm install
cp .env.example .env      # fill in from a deployed copy (setup writes the values to app/runtime.json)
npm run dev
```

## Rebuild the deployable app

```bash
bash scripts/make-deploy.sh     # writes ../app
cd .. && databricks bundle deploy && databricks bundle run setup
```

The client is prebuilt because the Databricks Apps npm proxy doesn't serve some of Univer's transitive packages.
`vendor/` holds local stubs for two of them.
