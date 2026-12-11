# Request Lifecycle

Recognized exact commands (`/grom review` or `/grom triage`) never terminate silently. An acknowledgement reaction (`eyes`, when enabled) confirms receipt but does not replace a final outcome.

Each command carries its own request identity (`request-<delivery id>`). Its outcome is visible in GitHub as one of a closed set of terminal states:

- `completed` — work finished and the canonical artifact was published;
- `reused` — the exact result for this revision already exists, with a link to it;
- `rejected` — the command lacked authority or the target was ineligible;
- `cancelled` — an accepted command lost authority before completion;
- `superseded` — an already-running run handles this work, naming the surviving run ID;
- `failed` — a technical error prevented completion, naming a safe reason code.

## Outcome Matrix

| Path | Terminal Proof in GitHub |
| --- | --- |
| Review or triage completed | Canonical Review, Check, or Issue analysis/specification |
| Same revision already published | `reused` receipt linking the existing Review or Issue comment, no model call |
| Command joined an active run | `superseded` receipt naming the surviving run ID |
| Unauthorized actor | Request-local `confused` reaction; canonical status of trusted runs is never overwritten |
| PR/Issue closed, draft, or revision changed | `rejected` before start or `cancelled` after admission |
| Workflow disabled via exact-base or instance config (`review.enabled`, `triage.enabled`) | `rejected` receipt with `review_disabled` or `triage_disabled`; automatic events and ordinary comments end silently |
| Stacked PR layer whose trunk merge base (its policy revision) cannot be resolved | `failed` with `stack_policy_base_unresolved` before any model call; no fallback to the lower layer's policy |
| Provider failed pre-inference with proved zero usage | Same run hands off once to the other configured provider; routing switch stays in durable logs only |
| Post-inference provider failure, coordinator quota, timeout, or validation failure | `failed` status/receipt without model retry |
| Accepted command did not reach a run within 3 hours | Delivery terminates with `command_not_started`; request-local reaction to author, evidence in durable log |
| Coordinator restart interrupted an active run | `failed` with `shutdown`, no automatic re-inference: next genuine event or command retries. Sole exception: Issue runs interrupted after durable output acceptance finish publication without re-invoking the model |
| Storage unavailable before durable publication plan | GitHub is not mutated; operational error recorded in durable log |
| Status comment hit transient GitHub error or unknown outcome | Durable `publish_failed`; up to 8 retries with exponential backoff from 30s to 1h |

Irrelevant automatic webhooks dropped before admission may remain silent. After durable admission, a recognized user command, or publication planning, either a public terminal artifact or a recoverable publication intent must exist. `publish_failed` is an operational queue state, not a terminal user outcome.

Pre-inference failover never creates a new request identity and never publishes an intermediate failure. The final GitHub artifact names only the provider that actually completed the work; initial routing choice, zero usage, reason code, and fallback invocation stay in operator logs and SQLite. If usage is unknown or non-zero—or if the second provider also fails—the standard public `failed` outcome applies.

Status identity follows delivery source. Automatic runs own one canonical status comment per subject: before each mutation, GROM verifies marker, authority, and exact stored body; existing matching comments are adopted, missing ones are created. Stale bodies are edited via PATCH only while the status comment remains the latest item in the timeline (last issue comment, with no newer Review or inline comment below it). Otherwise the old status comment is deleted and re-posted at the bottom so subscribers receive notifications instead of silent out-of-sight edits (breaking any direct link to the deleted comment). If GitHub rejects DELETE (other than 404) or timeline reads fail, GROM falls back to in-place PATCH.

Manual commands ending without a primary artifact (`reused`, `rejected`, `cancelled`, `superseded`, `failed`) receive an immutable **receipt**: a new comment stamped with the exact delivery marker, created once and never edited, checking only repository identity (later head pushes or closes do not cancel a command receipt). Successful commands do not receive a separate receipt—their answer is the Review, Check, or Issue analysis itself. Commands coalesced into one admission batch share one receipt for the selected delivery. Receipts are planned inside the same transaction that terminates or joins the delivery; redeliveries, restarts, and recovery locate the marker and never duplicate it. Status comments for restart-interrupted runs are planned inside the same transaction that cancels the run and delivered by startup recovery. A published status comment is not rewritten after a subsequent successful run—the newer Review or analysis further down the timeline is the current state. Check-run delivery errors for a PR are never masked as successful status publication.

Permanent authority errors, schema failures, exhausted 8-attempt retries, and legacy rows without stored bodies do not retry automatically and require a new command once resolved. Untrusted commands receive only a request-local reaction so they cannot overwrite trusted run status. Until reaction delivery succeeds, the delivery stays pending and retries during periodic recovery; transient command-processing errors likewise avoid premature termination.

Queue wait is bounded. An accepted executable command that has not started a run within 3 hours terminates with `command_not_started`; subjects actively held by a running review or triage pass are left untouched until the pass finishes. This deadline bounds silent drops, not queue concurrency: waiting behind active runs is normal, whereas 3 hours in queue indicates a stall the user must know about. Canonical subject status belongs to runs and is not overwritten by expired commands; the author receives a request-local reaction while `command_not_started` records by `deliveryId` in the durable log. Deadlines compare against receipt time before authorization so GitHub outages never strand commands indefinitely. Unclaimed or failed deliveries never block subsequent commands on the queue.

Restarts never cancel work silently and never replay inference on GROM's behalf. Any run interrupted before output acceptance terminates honestly as `failed` with reason `shutdown`, prompting the user to re-run or wait for the next event. `queued` runs survive restarts and execute under the normal scheduler. Issue runs interrupted after durable output acceptance finish publication without re-invoking the model; no other resume path exists.
