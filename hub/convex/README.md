# Atlas's server functions

Queries, mutations, actions and HTTP routes, written with Convex's function API and run on
Postgres by `../server/engine` (see `../AGENTS.md`). `schema.ts` defines the tables and
indexes; `http.ts` the agent, history and pairing routes under `/api`.
