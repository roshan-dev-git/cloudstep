# Cloudstep web (React + TypeScript)

A practice AWS console. Nothing calls AWS, and data stays in the browser. The original app is unchanged and is published at `/classic/`.

## Built
- IAM: users, groups, roles, JSON policies, policy simulator, sign-in with MFA, role switching, practice access keys, password policy, credential report
- EC2: instances, launch templates, AMIs, volumes, snapshots, recycle bin, security groups with outbound rules, key pairs, resize, instance roles, hibernation, system log
- EC2 user data that runs at the first boot, a web page you can open, and a simulated Linux terminal through EC2 Instance Connect, Session Manager or SSH, with instance metadata (IMDSv2) and the AWS CLI through the instance role
- EC2 purchasing: Spot requests with price spikes and interruptions, Spot Fleets, Reserved Instances, Savings Plans, Dedicated Hosts and Instances, Capacity Reservations and an hourly cost view
- Placement groups with simulated hardware failures, and network interfaces that move between instances
- Load balancing and scaling: Application and Network Load Balancers, target groups, Auto Scaling with target tracking
- EFS
- S3: text objects, versioning, seven storage classes with archive restore, lifecycle rules with a control to advance time, same-Region and cross-Region replication, Block Public Access, bucket policies evaluated together with IAM, static websites, default encryption, presigned URLs, and a page that opens any of these URLs as an anonymous visitor
- VPC: a "VPC and more" wizard, public and private subnets, route tables, internet and NAT gateways, Elastic IPs, network ACLs, peering, gateway and interface endpoints, flow logs, and a connection test that explains each hop
- RDS: Multi-AZ, failover, read replicas, snapshots, point-in-time restore, storage autoscaling
- Route 53: hosted zones, seven routing policies, health checks, DNS tester with TTL caching
- CloudShell with a simulated AWS CLI
- 8 guided CloudShell labs, 13 labs, 76 guided workflows, 32 exercises, 65 questions and a timed mock. Lab and question progress is shared with the original app.

## Not built here
- Aurora, RDS Proxy, ElastiCache, cross-Region replicas
- Gateway and Classic Load Balancers; step, scheduled and predictive scaling
- Geoproximity routing, CloudWatch alarm health checks, Resolver endpoints, domain registration
- Permissions boundaries, federation, and policy conditions other than MFA
- Fast Snapshot Restore, cross-Region copies
- IPv6, egress-only gateways, Transit Gateway, VPN, Direct Connect, endpoint policies, S3 interface endpoints, the default security group
- S3 Object Lock, ACLs, access points, event notifications, inventory, access logs, multipart upload, Transfer Acceleration, KMS key permissions, access from other accounts
- The original app's application builder, wider service catalog and PDF reader

The original app covers some of these. Waiting times are shortened, and the screens say so where it matters.

## Develop
    npm install
    npm run dev       # local development
    npm test          # simulator rules
    npm run build     # output in dist/
    npm run deploy    # publishes to your Cloudflare account (run `npx wrangler login` first)

## Vercel or Render
Import the repository and leave the root directory as the repository root. `vercel.json` and `render.yaml` there hold the build settings. On Render, choose New > Blueprint. The site is static, so free plans are enough.

## Cloudflare: build from GitHub
In the Cloudflare dashboard, create a Worker by importing this repository, then set:

- Root directory: `web`
- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`

The Worker name must be `cloudstep`, matching `wrangler.jsonc`.
