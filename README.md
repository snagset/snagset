# Snagset

**Website feedback your coding agent can read.** Your client clicks the thing
that's wrong and types. You get the comment pinned to the element, a
screenshot, the route, the browser and the console errors, and your coding
agent can pick it up over MCP.

**[Try it free on Snagset Cloud](https://cloud.snagset.com/sign-up?utm_source=github)**
· [Self-host it](#self-host-the-server) ·
[Docs](https://snagset.com/docs/?utm_source=github) ·
[snagset.com](https://snagset.com/?utm_source=github)

```html
<script src="https://cloud.snagset.com/snag.js" data-snag-site="prj_…" defer></script>
```

One script tag on the site. Clients press **Alt+C**, click, type. They need no
account, and they never count as seats.

- **Pinned to the element, not to a pixel.** A comment is found again after a
  redesign by test id, id, CSS path, text and role. If it can't be found, it
  says so instead of floating somewhere wrong.
- **What the client saw:** a screenshot, the route, the viewport, the browser,
  recent console errors and failed requests. Never keystrokes, mouse movement
  or a session replay.
- **Into your tools:** one click to GitHub, Linear, Jira or Trello, and new
  comments in Slack.
- **For your coding agent:** `@snagset/mcp` lets Claude Code, Cursor and any
  other MCP client read a thread, find the element in your source, reply and
  mark it ready for review. See [Connect your coding agent](docs/mcp.md).
- **Open source:** the server is AGPL-3.0, and the widget, the MCP server and
  the installer are MIT. Run it on your own Node and Postgres, or let Cloud
  run the same engine.

## Self-host the server

```bash
npm create snagset@latest my-review
cd my-review
npm install && npm start
```

Put a Postgres URL in `.env` as `DATABASE_URL`, open `http://localhost:8080`
and claim the instance: the first person to fill in the setup screen becomes
the owner. See [Self-hosting](docs/self-hosting.md).

## Add the widget to a site

A script tag, which the dashboard prints for each site:

```html
<script src="https://review.example.com/snag.js" data-snag-site="prj_…" defer></script>
```

Or from npm: `npm i snagset`, then `snagset.init({ host, site })`, or one of
`snagset/react`, `snagset/vue`, `snagset/astro`, `snagset/next`,
`snagset/vite`. All of them write that same tag. See
[Quickstart](docs/quickstart.md).

## Repository layout

| | |
|---|---|
| `apps/server` | `@snagset/server`: API, bin, migrations (AGPL-3.0-only) |
| `apps/dashboard` | the dashboard the server ships (AGPL-3.0-only) |
| `packages/create-snagset` | `npm create snagset` (MIT) |
| `packages/widget-core` | the widget: stub, runtime, panels, capture (MIT) |
| `packages/widget-npm` | `snagset` on npm: the loader and framework subpaths (MIT) |
| `packages/mcp` | `@snagset/mcp`: the agent server (MIT) |
| `packages/types` | the wire contract and name registry (MIT) |
| `packages/adapters` | the outbound sanitiser (MIT) |

## Building and testing

```bash
pnpm install
pnpm typecheck
pnpm build:widget
pnpm test          # unit tests, every package
```

Database-backed tests run when `SNAGSET_TEST_DATABASE_URL` points at a
throwaway Postgres (they drop and recreate the schema), and skip otherwise.

## Licence

The server and dashboard are **AGPL-3.0-only**; the widget, the libraries it
is built from and the `create-snagset` scaffolder are **MIT**.
[LICENSE.md](LICENSE.md) explains the split.

## Where development happens

Development happens in a separate repository; this one receives a clean copy
of each release. Self-hosting is community supported; Snagset Cloud has
support at support@snagset.com.
