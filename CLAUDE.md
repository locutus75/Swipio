# Swipio

General way of working: follow the owner's project guideline (in Dutch, in a private repository, so the link only opens for the owner)
https://github.com/locutus75/AI-Projects-Manager/blob/main/PROJECTRICHTLIJN.md
(branches, pull requests, user interface, going live, secrets). Anything in this file takes precedence over it.

Hard rules, even if the guideline cannot be opened:
- Never push directly to main; always use a branch and a pull request.
- Do not merge or deploy anything without explicit approval from locutus75.
- Never commit secrets; only .env.example with empty values.
- No native browser popups (`alert()`, `confirm()`, `prompt()`); use a dialog in the style of the app.

## Project
- Purpose: swipe on items in a collection; items are allocated when the deadline passes.
- Stack: static frontend (`public/`), Cloudflare Worker with a D1 database (`src/`, `migrations/`), Node 22.5 or later for tooling.
- Features, allocation rules and settings: see [README.md](README.md).

## Running and testing locally
- Install: `npm ci`
- Run: `npm run dev`, then open http://localhost:3100. No Cloudflare account needed.
- Test: `npm test`

## Going live
- **Every merge to main goes live**: the workflow tests, applies database migrations, deploys the Worker and publishes the site on GitHub Pages. Approval to merge is also approval to deploy; say so in the pull request.
- Database changes go in a new numbered file in `migrations/`. Never edit an existing one.
- Rollback: revert the merge through a pull request. Migrations are not rolled back, so keep them additive.
