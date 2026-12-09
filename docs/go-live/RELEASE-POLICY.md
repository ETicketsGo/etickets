# ETicketsGo release policy

Status: permanent. Applies to every change that is recommended for merge to `main` and to every
production release. Adopted 2026-12-09 at the owner's direction, after the email certification
review showed that a green CI run and a developer's own report had both been taken as readiness.

ETicketsGo is founder-operated: the founder is the only operator and the only approver. So the
"independent review" below is an independent **check of the evidence**, done by a reviewer
(person or agent) that did not write the change. It is not a second staff member, and this
policy never asks the founder to do routine technical validation.

## 1. The rule in one line

Nothing is called ready - to merge or to release - until a reviewer who did not write it has
checked the code, the tests and the running result, and written down what was verified, what was
not, and why.

## 2. What counts as evidence

| Claim               | Evidence that proves it                                                                                         | Not enough on its own               |
| ------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| The code is correct | A reviewer read the diff; a test exists for each new rule and fails when the rule is broken (a mutation check)  | "Tests pass"; line counts; coverage |
| CI is green         | The run id for the exact commit being merged, every required job `success`, none skipped that should have run   | A green tick on an older commit     |
| It works for users  | The journey run on QA (or locally against the merged code) and its screens or rendered output looked at         | A unit test; a 200 response         |
| It is safe          | Security, privacy and money rules named in the PR, each with a test or a read-only check against the real data  | "No secrets in the diff"            |
| It is what ships    | The commit hash deployed equals the commit reviewed (verify-deployed); rollback ids written down before release | The deploy job finished             |

A stacked PR that CI does not run on (CI runs on PRs into `main`, `develop` and `release/**`) is
certified on a combined branch that contains it and everything below it, and that combined run is
named in the report.

## 3. Before recommending a merge

1. **Independent review.** A reviewer that did not write the change reads the diff and the tests,
   reruns the tests for what changed, and tries to break the new rules (mutation: change the
   rule, see a test fail).
2. **CI on the exact commit.** Record the run id and its result. A failure is read, not retried
   blindly; a flaky test is named as such with its history.
3. **User-visible change is looked at.** Screens or rendered output (emails, PDFs, receipts) are
   checked at the sizes and modes the project uses (phone and desktop, light and dark, every
   language shipped). Generic placeholders do not count as coverage.
4. **Risk areas get proof.** Money, payments, payouts, refunds, auth, roles, privacy, personal
   data and migrations each need a test that proves the rule, plus the read-only checks the
   change depends on (for example who would receive a message in production).
5. **The report says PASS only for what was verified.** Anything not verified is UNVERIFIED with
   the reason and what would verify it. Never mark an unverified item PASS.

## 4. Before a production release

1. Everything in section 3, on the commit to be released.
2. The release is explicitly approved by the owner for that commit. Approval for one commit or
   one release does not carry to the next.
3. Rollback ids (current deployment per service) are recorded before deploying.
4. After deploying: the deployed commit is verified per service, and the changed journeys are
   probed on production without touching customer data.
5. No production data, credentials, secrets, DNS or environment variables change as part of a
   release unless the owner approved that specific change.

## 5. The verdicts

Every certification report ends with two separate verdicts, each one of:

- **READY** - every required item verified, with evidence listed.
- **READY WITH CONDITIONS** - named conditions, each with an owner and how it will be checked.
- **NOT READY** - the blockers, each with what would clear it.

A merge verdict is not a release verdict. A change can be ready to merge and not ready to
release (for example, waiting on a real-mail-client check).

## 6. What the founder is asked for

Only what nobody else can give: business decisions, access the reviewer does not have (a test
inbox, an account), and the release approval. Each such ask is collected into one request,
stating what is needed, why, and what is blocked until it arrives.
