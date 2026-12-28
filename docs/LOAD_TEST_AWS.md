# Load test with "Distributed Load Testing on AWS"

[Distributed Load Testing on AWS](https://github.com/aws-solutions/distributed-load-testing-on-aws) (DLT) is Amazon's own
tool for sending very much traffic from many machines. It only sends. What it tests has to run somewhere else, so there are
always two parts, and both live in **your own AWS account**:

| Part | What it is |
|---|---|
| Practice site | Max Booster as it is published, on a throwaway database, without a single key (`scripts/testing/practice-site.mjs`) |
| Senders | DLT. It starts many small machines that behave like visitors (`scripts/testing/aws/max-booster.js`) |

**Never aim it at Replit or at a site that people use.** Replit forbids putting undue load on its service. The packages refuse
every public address by themselves: only a private network or an internal AWS load balancer is accepted.

## The steps

`node scripts/testing/aws-load-test.mjs` prints the plan: 100,000 a minute first, 150,000,000 a minute last. Start a step only when the
one before it held. The senders stop by themselves when more than 5 % of the requests fail.

1. In AWS, set a budget alarm first (Billing → Budgets).
2. Start DLT with Amazon's template, in the same private network (`ExistingVPCId`) as the practice site.
3. On the practice machine, inside that network and without a public address: `npm run build && node scripts/testing/practice-site.mjs --workers=4`.
   It prints its private address and writes `practice-customers.json`. It closes and deletes itself after two hours.
4. Pack the first step: `node scripts/testing/aws-load-test.mjs --target=http://10.… --customers=practice-customers.json --steps=100000`.
5. Start it: `dlt scenarios create --from-file .local/load-test/step-000100000.json` (`deployment/cli/dlt-cli.mjs` in Amazon's project).
6. Afterwards delete the practice machine and the DLT stack, or they go on costing money.

## What Amazon limits

- How many senders run at once depends on the account's Fargate quota (2 processors each). 150,000,000 a minute needs about
  2,500 senders, 5,000 processors. New accounts have to ask for that.
- Through CloudFront, more than 500,000 requests a second need Amazon's approval beforehand. 150,000,000 a minute is 2,500,000 a second.

## What is tested and what is not

The package is run by `node scripts/testing/capacity.mjs --k6=<program>` with the same command line that DLT uses, and Amazon's own
command-line program accepts the description (`--dry-run`). It has not been started on AWS yet.

One Max Booster machine keeps its storage on itself, so several machines cannot share the work yet. Until they can, the largest
useful step is what one machine holds (`scripts/testing/capacity.mjs`).
