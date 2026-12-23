# Night Shift public showcase

The public showcase and local operator dashboard have separate entry points and build outputs. This folder contains only the reviewed three-run projection, static UI, and its build configuration. The older repair-only `dashboard:export` command is unchanged and is not the Night Shift showcase.

## Preview

- Public production preview: `npm.cmd run showcase:build` then `npm.cmd run showcase:preview` (loopback port 4174).
- Local operator: `npm.cmd run build`, then `npm.cmd run dashboard:api` and `npm.cmd run dashboard:dev` in separate terminals (loopback ports 4317 and 5173).

## Static Vercel settings

For a project backed by reviewed repository contents, use the repository root, framework preset **Other**, build command `npm run showcase:build`, and output directory `showcase/dist`. Use the project’s supported Node version (Node 22.18+). No API routes, environment variables, rewrites, or server functions are required. Publish only the built static files; do not publish the local operator build, the `data/` tree, or run folders. No deployment has been performed.

`showcase/evidence.json` is a portable projection and is sufficient for builds without the raw campaigns. To deliberately regenerate after review in the evidence-owning workspace, run `cmd /c "node scripts/showcase-evidence.mjs > showcase/evidence.json"`. The exporter reads only the three configured run IDs, selects approved scalars and timestamps, and aggregates the overnight execution stream into 10-minute UTC bins. It does not export raw lines or change the originating evidence. Run `npm.cmd run showcase:build` followed by `node --test scripts/showcase-evidence.test.mjs` to compare the projection to the real local evidence and check the emitted asset boundary. The download links use the same reviewed projection as the visible page.
