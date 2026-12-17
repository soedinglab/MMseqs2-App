# marv-mcp

An MCP server for a [Foldseek Search Server](https://github.com/soedinglab/MMseqs2-App) such as [search.foldseek.com](https://search.foldseek.com): Foldseek monomer and complex search, FoldMason alignment and FoldDisco motif search.
Results come back as short summaries or complete files, and hits or alignment columns can be forwarded into the next job.

## Install

### Claude Desktop and Cowork

Install `marv-api-v<version>.mcpb` as a Desktop extension.
It searches search.foldseek.com and shares files through `marv-shared` in your home folder; both can be changed during installation.
Cowork needs this bundle: it does not run the runtime a Claude plugin bundles.

### From source

Requires Node.js 18 or later. From the repository root:

```bash
npm ci --prefix frontend/lib
npm ci --prefix mcp
claude mcp add marv -e MARV_BASE_URL=https://search.foldseek.com -- node "$PWD/mcp/bin/marv-mcp.js"
```

`frontend/lib` holds the structure reader the server shares with the web app.
In one client, use either a checkout or a plugin that bundles the server, not both.

### Bundles

```bash
npm run build:mcpb --prefix mcp             # mcp/dist/marv-api-v<version>.mcpb
npm run build:plugin-runtime --prefix mcp   # mcp/dist/marv-api-runtime-v<version>.zip
```

### Over HTTP

```bash
MARV_BASE_URL=https://search.foldseek.com node mcp/bin/marv-mcp.js --http --host 127.0.0.1 --port 8080
```

Clients that are not on loopback cannot use local paths.
Put TLS and authentication in front of anything not on loopback.

## Tools

| tool | |
|---|---|
| `list_databases` | the databases this deployment offers, optionally for one tool |
| `foldseek_search` | search a monomer, given as structure text, an accession or a file in `imports/` |
| `multimer_search` | search a complex |
| `folddisco_search` | search a motif such as `A123,A156,W201` |
| `foldmason_msa` | align two or more structures |
| `get_ticket_status` | a job's status, and the job it was forwarded from |
| `get_result_summary` | what a finished result holds, without the rows |
| `export_result` | the complete result as files in `exports/` |
| `select_hits` | name a set of hits |
| `select_msa_columns` | name FoldMason columns and get the motif they map to |
| `send_to` | forward a hit, a selection or columns into a new job |
| `get_shared_dir` | the shared folder's verified paths |

Searches return a ticket at once. `taxFilter` takes taxon ids or scientific names, such as `"Bacteria,!Escherichia coli"`, and `validateOnly` checks a submission without sending it.
A failed call returns `{ isError: true, code, error }`, and a check that found problems `{ ok: false, problems }`: test `isError` first, then `ok`.

`send_to` rebuilds the structure for its destination and records the source on the new ticket.
FoldMason from a selection also gets the query as its `queryIdx` searched it, one chain or one model of an NMR ensemble.
From a FoldDisco selection it gets one hit per target; a multi-chain hit or query is cut down to its motif chains, in the query's chain order, and a single-chain one is sent as it is.
Chains get distinct one-character ids, and `derivedFrom.renamedChains` keeps the names they replaced.

## Analysis catalog

A companion plugin such as claude-in-marv can describe the analyses it runs on exported files in a catalog, `marv-api/analysis-catalog@1`, named by `MARV_ANALYSIS_CATALOG`.
With one, `export_result` adds an `analysis` block listing the subcommands that fit the result, judged by its tool and the roles of its files, with a command for the first and the plugin skill behind each.
`get_result_summary` names the subcommands as `analysisAfterExport` for a finished result, the two tools' descriptions point to them, and the server gives the client instructions that do the same.
The command carries real paths only when `MARV_ANALYSIS_CLI` names the plugin's CLI and the client runs on this machine; otherwise the CLI and the shared folder are placeholders.
A plugin may also keep a copy of its CLI in the shared folder and name it, relative to that folder, in `MARV_ANALYSIS_SHARED_CLI`.
While that copy exists, a client elsewhere gets a command that runs it from `<shared-root>`, so a shell that mounts the shared folder runs the analysis on the export where it is, without staging.

## Shared folder

`MARV_SHARED_DIR`, by default `marv-shared` in the home folder, is shared with the client.
The server reads `queryRef` and `fileRefs` from `imports/`, kept 1 h after last use, and writes exports to `exports/`, kept 30 min.
A path must stay inside `imports/` once symlinks are resolved.

## Configuration

| variable | default | |
|---|---|---|
| `MARV_BASE_URL` | **required** | deployment origin, e.g. `https://search.foldseek.com` |
| `MARV_STATE_DIR` | `~/.marv` | cached results and selections |
| `MARV_SHARED_DIR` | `~/marv-shared` | the folder shared with the client |
| `MARV_INPUT_TTL` | `1h` | how long a file in `imports/` is kept after last use |
| `MARV_ARTIFACT_TTL` | `30m` | how long exported files are kept after last use |
| `MARV_RESULT_TTL` | `24h` | how long cached results are kept after last use |
| `MARV_LOCAL_PATHS` | `1` | `0` withholds local paths, for remote deployments |
| `MARV_API_PATH` | `/api` | for a deployment behind a path prefix |
| `MARV_BASIC_AUTH_USER`, `MARV_BASIC_AUTH_PASS` | — | HTTP basic auth, if the deployment wants it |
| `MARV_RESULT_ROW_CAP` | unset | overrides the assumed per-database hit cap |
| `MARV_ANALYSIS_CATALOG` | unset | a plugin's [analysis catalog](#analysis-catalog) |
| `MARV_ANALYSIS_CLI` | unset | the path of that plugin's analysis CLI on this machine |
| `MARV_ANALYSIS_SHARED_CLI` | unset | the path of a copy of that CLI inside the shared folder, relative to it |

| option | |
|---|---|
| *(none)* | serve over stdio |
| `--http --host H --port N` | serve Streamable HTTP |
| `--gc` | delete expired files and cached results, report and exit; `--dry-run` only reports |

## Source layout

| path | |
|---|---|
| `bin/marv-mcp.js` | entry point: `src/` in a checkout, `dist/server.mjs` in a release |
| `src/server.js`, `src/config.js`, `src/app.js` | transport, configuration and the state the tools share |
| `src/tools/` | tool schemas and handlers |
| `src/backend.js` | requests to the Foldseek Search Server |
| `src/results/` | reading and summarizing results |
| `src/selections/` | saved hit and column selections |
| `src/submit/` | building and submitting queries |
| `src/export/` | result files in the shared folder |
| `src/analysis/` | the analyses a plugin's catalog suggests for an export |
| `src/local/` | the state directory, shared inputs and cleanup |
| `src/shared/` | helpers; `web.js` imports what the server shares with the web app's `frontend/lib` |
| `scripts/` | the bundles |

Changes in each release are in [`CHANGELOG.md`](CHANGELOG.md).

## License

GPL-3.0-or-later.
