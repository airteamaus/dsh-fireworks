# Fireworks

Run DeepSeek Harness on Fireworks and keep web access working without a
DeepSeek account, DeepSeek API key, or DeepSeek sign-in.

## Install from GitHub

This directory is the package root of
[`airteamaus/dsh-fireworks`](https://github.com/airteamaus/dsh-fireworks).
Add it in **Plugins > Add plugin** (or `plugin_manager` `install_bundle`) with
a Git spec:

```
github:airteamaus/dsh-fireworks
github:airteamaus/dsh-fireworks#<commit>
```

A committed hash is the reproducible choice. The package name (`@local/dsh-fireworks`)
is only a profile-local identifier for Git installs; rename it to your own scope
before publishing to npm. Private repositories install through your Git
credentials or SSH key — the plugin manager checks reachability with
`git ls-remote` first and lets pnpm handle authentication and its HTTPS-to-SSH
fallback. `"private": true` only blocks an npm publish, not a Git install.
The plugin needs DSH 0.2.2-rc.5 or newer (`engines.dsh`), a Fireworks API key
on each machine, and Python 3.10+ as described below.

The bundle makes three changes:

1. **Inference through Fireworks.** It registers the `fireworks` route on the
   harness's multi-provider LLM adapter and makes
   `accounts/fireworks/routers/deepseek-flash-latest` the default model.
2. **Keyless web tools.** It ships a small MCP server with an improved fetch,
   prepares its private Python environment on first use, and registers it with
   the profile's MCP manager. Search goes to DuckDuckGo; pages are fetched
   directly from their sites.
3. **Two small composition changes.** It pins the built-in DeepSeek web
   search/fetch billing to the DeepSeek API key, so `web_search` is withheld
   rather than reaching for a sign-in when no key exists. When the bundle
   registers its own server, it also adds one short system-prompt note steering
   the model to `search` and `fetch_page` over the built-in tools.

Turn the bundle off in **Plugins** to remove all three effects. A profile-level
row still overrides a bundle row (see Notes), so a saved model selection in the
profile keeps applying after the bundle is disabled.

## Requirements

- A Fireworks API key, stored as `FIREWORKS_API_KEY` (Settings > Models, or
  `$DSH_HOME/.env`).
- Python 3.10 or newer, already installed. Homebrew, pyenv, python.org, and
  PATH installations are detected in that order; set `pythonPath` in the
  profile configuration to choose a specific interpreter (see Configuration).
  The Desktop app's own bundled runtime is not used because its hardened
  signature cannot load pip-installed native extensions.
- Network access on first start. The plugin installs `curl_cffi`,
  `beautifulsoup4`, and the MCP SDK into a private virtual environment of about
  60 MB under `$DSH_HOME/cache/dsh-fireworks/`. Expect the first start to take
  roughly half a minute; later starts reuse it. When the dependency pins
  change, a new environment is created and the old one is left in place and can
  be deleted.

## Web tools

The server registers as `websearch` by default, so the model sees:

- `mcp__websearch__search` — DuckDuckGo Lite results (titles, URLs, snippets),
  up to 10 results per query, with a configurable region.
- `mcp__websearch__fetch_page` — reads one page as paged text: follows up to
  five redirects itself (absolute or relative), resolves the host and refuses
  private, loopback, and link-local addresses, strips scripts and navigation,
  and returns a `start`/`max_length` window so long pages can be read in
  pieces.

The bundled `search` uses Chrome TLS impersonation (`curl_cffi`) because
DuckDuckGo challenges a plain client from many networks. The server is the
keyless replacement for the built-in `web_search`, which is served by the
DeepSeek Search API on non-DeepSeek model routes and needs a DeepSeek
credential. The built-in `web_fetch` remains available; `fetch_page` is the
better reader for long pages and redirect-heavy sites.

If the profile already configures an MCP server named `websearch` (for example
by hand in `cordis.patch.yml`), the bundle logs a warning and leaves it alone:
it does not prepare or register a duplicate. Tool names are then whatever that
profile server provides. If its tools are the same two, they keep their names.

## Configuration

The bundle's Host row accepts:

| Field | Default | Meaning |
|---|---|---|
| `serverName` | `websearch` | MCP namespace; tool names become `mcp__<serverName>__*` |
| `region` | `au-en` | DuckDuckGo region code for searches |
| `pythonPath` | auto | Interpreter used to create the private environment |

The row lives in the bundle, so override it from the profile's own
`$DSH_HOME/profiles/<profile>/cordis.patch.yml`; a bundle row is replaced on
update:

```yaml
- id: fireworks
  config:
    pythonPath: /opt/homebrew/bin/python3
    region: gb-en
```

Alternatively set `FIREWORKS_PYTHON` or `DSH_PYTHON` in the launch
environment; both are considered before the automatic candidates.

## Troubleshooting

The web tools appear only after the environment is ready. If `mcp__websearch__*`
tools are missing, the harness log contains a `[fireworks]` line explaining
why. Common causes:

- **No Python 3.10+ found.** Install one or set `pythonPath`, then restart the
  harness. macOS's `/usr/bin/python3` is usually too old.
- **The first `pip install` failed.** Check network and proxy settings, then
  restart; a partial environment is rebuilt automatically.
- **A profile server owns the `websearch` name.** Remove that server entry (or
  set this bundle's `serverName` to something else) to stop the warning and let
  the bundle provide the tools.

## Notes and limitations

- The Fireworks route fails with `MISSING_CREDENTIAL` until `FIREWORKS_API_KEY`
  resolves. That is the only required credential; no DeepSeek sign-in is
  involved.
- A profile-level `agent-default-model` row (where the Models page saves a
  selection) wins over the bundle's default, and a profile-level
  `web-deepseek-api` row replaces the bundle's billing pin. The bundle's
  defaults apply only where the profile does not set its own.
- The first start runs `pip install` in the background. Web tools appear once
  that finishes; the rest of the harness is usable meanwhile.
- Search quality is DuckDuckGo's, not DeepSeek Search's. Pages behind a
  JavaScript wall or an interactive challenge can still fail to read. The
  private-address check validates the addresses a host resolves to at request
  time; it is not a network sandbox.
- The plugin requires a profile with an MCP manager (the Web and Desktop
  profiles have one); on profiles without it the row stays inert.
