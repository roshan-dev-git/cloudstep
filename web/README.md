# Cloudstep web (React + TypeScript)

New version of the simulator, moving over screen by screen. Nothing calls AWS; data stays in the browser.

Done: console home, EC2 (launch, lifecycle, details), S3 (buckets, text objects), VPC (VPCs, subnets), IAM (users, groups, roles, policies, policy simulator).
Not moved yet: CloudShell, other services, labs, practice exam. The original app has them and is published at /classic/.

    npm install
    npm run dev       # local development
    npm test          # simulator rules
    npm run build     # output in dist/
    npm run deploy    # publishes to your Cloudflare account (run `npx wrangler login` first)

## Cloudflare: build from GitHub
In the Cloudflare dashboard, create a Worker by importing this repository, then set:

- Root directory: `web`
- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`

The Worker name must be `cloudstep`, matching `wrangler.jsonc`.
